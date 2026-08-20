# Step 5 — Durable Analysis Worker and Deterministic Policy

**Completion status:** Complete in code, unit/static verification, and Step 7
Docker-backed scenario execution. The worker has been exercised with pinned
PostgreSQL, Redis, Collector, ClickHouse, stable traffic, and candidate traffic.

## Purpose and authority boundary

Step 5 turns the closed observation window of a release into durable evidence and
one deterministic verdict. It adds an API-to-worker hand-off, but it does not
grant the worker permission to change traffic, deploy an image, invoke Jenkins,
or call an LLM.

The worker may transition a release only from `ANALYSIS_QUEUED` to `ANALYZING`
and, after persisting its result, to `REPORT_READY`. The Step 7 Jenkins
pipeline reads that persisted verdict and performs the guarded infrastructure
mutation.
This separation is intentional: an analytics process cannot promote itself.

```text
Jenkins ──authenticated API──> PostgreSQL release + analysis run
                                      │
                                      └──deterministic job ID──> Redis / BullMQ
                                                                     │
ClickHouse <──typed, read-only query── worker ──> PostgreSQL evidence + decision
                                                                     │
Jenkins (future) <──────────── reads verdict / evidence ───────────┘
```

## Queue protocol and at-least-once safety

`POST /v1/releases/:releaseId/analyses` is valid only after the state machine
has recorded `COLLECTING -> ANALYSIS_QUEUED`, which closes the observation
window. The API creates or reuses `attempt = 1` in `analysis_runs` under a
serializable PostgreSQL transaction. Its queue ID is deterministic:

```text
analysis-{release UUID}-1
```

The API publishes BullMQ job `analyze` with exactly `{ analysisRunId, releaseId
}` after that durable write. BullMQ rejects colons in custom job IDs, hence the
hyphenated form. A repeat endpoint call returns the same run and sends the same
job ID, so a retry cannot create a second logical analysis.

There is deliberately no claim that PostgreSQL and Redis are one atomic
transaction. If publishing fails after the durable insert, the endpoint returns
the queue failure while the run remains `QUEUED`; Jenkins can safely retry the
same endpoint and enqueue the original job. Step 7 will make that retry part of
the pipeline. This is an explicit, observable hand-off rather than a hidden
best-effort side effect.

BullMQ may redeliver jobs after a process failure. Therefore PostgreSQL—not a
worker's memory nor a Redis lock—is the authority for result ownership:

1. The worker reads `analysis_runs` and verifies its release ID.
2. In a serializable transaction it claims only a `QUEUED` row or a `RUNNING`
   row whose database claim TTL expired.
3. It records `RUNNING`, `claimed_at`, `claim_expires_at`, and increments
   `processing_attempt`; the first claim also performs the guarded
   `ANALYSIS_QUEUED -> ANALYZING` transition.
4. Only the winner queries telemetry and writes the normalized evidence plus
   decision in one transaction. A duplicate sees `busy` or `already-completed`
   and performs no write.

The default claim TTL is 120 seconds (`RELEASEGUARD_ANALYSIS_CLAIM_TTL_SECONDS`,
bounded to 30–3600). A crash cannot leave a permanent lock. If a prior worker
runs past its TTL, a later claimant can proceed; completion is idempotent and
the unique `release_decisions.analysis_run_id` constraint prevents two final
decisions for one run.

## Durable evidence model

The shared persistence package owns the [schema](../packages/persistence/prisma/schema.prisma)
and reviewed [Step 5 migration](../packages/persistence/prisma/migrations/20260816233000_add_analysis_runs_and_decisions/migration.sql).
Both the API and worker compile against this package; neither owns a private
copy of the database schema.

| Table               | Why it exists                                          | Core invariant                                           |
| ------------------- | ------------------------------------------------------ | -------------------------------------------------------- |
| `analysis_runs`     | Durable hand-off, retry state, fixed window, watermark | Unique `(release_id, attempt)` and unique `queue_job_id` |
| `metric_snapshots`  | Baseline/candidate metrics used by the decision        | Unique `(analysis_run_id, version)`                      |
| `policy_violations` | Machine-readable explanation of policy branches        | Unique `(analysis_run_id, code)`                         |
| `release_decisions` | Immutable deterministic outcome                        | One row per run (`analysis_run_id` unique)               |

The worker writes a metric snapshot only after it has normalized counters,
rates, and latency from ClickHouse. It writes no telemetry blob and no raw
request body. The decision stores its policy version, risk score, verdict, and
short reason list. A future investigator reads these durable rows and separate
aggregate evidence queries; it never changes the decision.

## Pure policy engine

[`RiskEngine`](../packages/domain/src/policy.ts) is synchronous and has no
database, queue, HTTP, ClickHouse, or AI imports. It receives two normalized
checkout metric snapshots plus a telemetry watermark and returns one of
`PROMOTE`, `HOLD`, `ROLLBACK`, or `INSUFFICIENT_DATA`.

Every release stores a complete policy JSON snapshot; it is parsed strictly by
`parseReleasePolicy`. There is no current-default fallback, so later edits to a
demo policy cannot reinterpret an older release. The bundled reproducible
policy is `demo-v1`:

| Rule                               |            `demo-v1` value | Effect                                                                           |
| ---------------------------------- | -------------------------: | -------------------------------------------------------------------------------- |
| Minimum candidate requests         |                        100 | Fewer requests returns `INSUFFICIENT_DATA`                                       |
| Telemetry lag tolerance            |                 10 seconds | A stale/missing candidate watermark returns `INSUFFICIENT_DATA`                  |
| Shared absolute error / P95 limits |                2% / 500 ms | If both versions breach either limit, return `HOLD` rather than blame the canary |
| Critical candidate error           | 5% and 3x stable reference | Immediate `ROLLBACK`                                                             |
| Critical P95 regression            | >500 ms and >200% increase | Immediate `ROLLBACK`                                                             |
| Stable error floor                 |                       0.1% | Prevents division by zero in the multiplier                                      |
| Risk thresholds                    |       hold 30, rollback 60 | Non-critical score chooses `PROMOTE`, `HOLD`, or `ROLLBACK`                      |
| P99 diagnostic floor               |             1,000 requests | P99 is retained as evidence only below this sample size                          |

For a non-critical comparison, the engine uses:

```text
errorDelta           = max(0, candidateErrorRate - stableErrorRate)
p95IncreasePercent   = 100 * (candidateP95Ms - stableP95Ms) / stableP95Ms
errorScore           = min(40, errorDelta * 2000)
p95Score             = min(35, max(0, p95IncreasePercent))
absoluteLatencyScore = 10 when candidateP95Ms > absoluteMaxP95Ms, else 0
riskScore            = round(min(100, errorScore + p95Score + absoluteLatencyScore))
```

The response exposes error delta as percentage points and P95 change as percent;
the two are not interchangeable. A positive, finite stable P95 is required
before the percentage calculation. Critical rule branches return risk 100.
The shared-dependency guard runs before candidate attribution, making an
upstream outage a `HOLD`, not an automatic canary rollback. A non-critical
`HOLD` or score-derived `ROLLBACK` also persists a `RISK_SCORE_HOLD` or
`RISK_SCORE_ROLLBACK` violation, so a threshold verdict never has an empty
reason list.

## Typed ClickHouse evidence boundary

[`TelemetryRepository`](../packages/domain/src/telemetry.ts) is the domain
interface. [`ClickHouseTelemetryRepository`](../apps/releaseguard-worker/src/telemetry.repository.ts)
is its only SQL implementation. It receives a fixed release ID, explicit
baseline and candidate versions, checkout/inventory service names, and a
closed-open time window:

```sql
Timestamp >= toDateTime64({windowStart:String}, 9, 'UTC')
AND Timestamp < toDateTime64({windowEnd:String}, 9, 'UTC')
```

All query values are ClickHouse parameters—not interpolated SQL. Span duration
is converted from OpenTelemetry nanoseconds to milliseconds in the repository.
It obtains request count, `Error` status spans, and P50/P95/P99 only from
canonical `checkout.request` server spans. The candidate watermark is the latest
candidate checkout timestamp in the same release/window. It also exposes
checkout-normalized inventory operation counts, top slow operations, and
sanitized error signatures for later evidence/reporting work.

The Collector/ClickHouse enum strings are runtime compatibility settings, not
domain assumptions: `CLICKHOUSE_SERVER_SPAN_KIND=Server` and
`CLICKHOUSE_ERROR_STATUS=Error` by default. Change either only
after the pinned telemetry verification proves the storage schema still matches.
The repository wraps unavailable or malformed telemetry responses in
`TelemetryUnavailableError` so retries are explicit.

## Failure and retry contract

The worker uses `@nestjs/bullmq`'s `WorkerHost` processor with concurrency from
`RELEASEGUARD_WORKER_CONCURRENCY` (default 2, bounded 1–10). Each job has three
attempts with a one-second exponential base backoff. It records failures before
deciding whether to rethrow:

| Condition                                 | Persisted run state          | BullMQ behavior                        | Release state             |
| ----------------------------------------- | ---------------------------- | -------------------------------------- | ------------------------- |
| ClickHouse unavailable/malformed response | `QUEUED`, retryable code     | Rethrow until attempt budget exhausted | `ANALYZING`               |
| Transient/unknown worker failure          | `QUEUED`, retryable code     | Rethrow until attempt budget exhausted | `ANALYZING`               |
| Invalid policy or incompatible run state  | `FAILED`, non-retryable code | Job completes without a useless retry  | `FAILED` where applicable |
| Last retryable queue attempt              | `FAILED`, retryable code     | No further retry                       | `FAILED`                  |
| Completed/duplicate delivery              | Unchanged                    | Completes immediately                  | Unchanged                 |

Failure codes are restricted to a short class-like identifier. The worker does
not persist database connection strings, ClickHouse messages, request payloads,
or stack traces in the release evidence tables.

## Configuration, build, and verification

The API now requires `REDIS_URL`; the worker requires `DATABASE_URL`,
`REDIS_URL`, `CLICKHOUSE_URL`, `CLICKHOUSE_DB`, `CLICKHOUSE_USER`, and
`CLICKHOUSE_PASSWORD`. All are listed in [.env.example](../.env.example).
Compose starts the worker only after PostgreSQL, Redis, and ClickHouse are
healthy, and [the image build script](../scripts/build-demo-images.sh) produces
both API and worker images.

Run the checks that do not require Docker:

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm verify:workspace
pnpm --filter @releaseguard/persistence prisma:validate
```

The pinned Docker stack and all three scenario verdicts were executed in Step 7;
see [the Jenkins and scenarios record](11-step-7-jenkins-pipeline-and-scenarios.md).
The remaining specialized integration rows in [the acceptance plan](04-acceptance-and-test-plan.md)
(for example real error-log ingestion and live broker retry under an outage)
remain required before a final project claim.

The unit and static assurance that protects this behavior is documented in
[Step 6](10-step-6-analysis-assurance.md).
