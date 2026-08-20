# Step 6 — Analysis Assurance: Evidence, Failure, Watermark, and Concurrency

**Completion status:** Complete for deterministic unit/static verification.
Step 7 additionally verified the pinned PostgreSQL, Redis, ClickHouse, and
Collector path with three Docker-backed scenarios. The specialized live rows
listed below still remain; mocked tests and the scenario matrix do not replace
each other.

## Purpose

Steps 4 and 5 establish the release state and analysis implementation. This
step proves the safety-critical behavior at the boundaries that are easiest to
get subtly wrong: duplicate delivery, transient versus terminal failures,
telemetry freshness, query parameterization, and malformed aggregate evidence.

The goal is not test count. Each test maps to a release-safety claim that can be
explained during a review or interview.

## Safety claim map

| Claim                                                             | Proof location                                                                                                                             | What the test establishes                                                                  |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| A stale or absent telemetry watermark cannot promote a release    | [policy tests](../packages/domain/src/policy.test.ts) and [worker service tests](../apps/releaseguard-worker/src/analysis.service.test.ts) | Produces and persists `INSUFFICIENT_DATA`, not a retry or a promotion signal               |
| The precise freshness boundary is accepted                        | [policy tests](../packages/domain/src/policy.test.ts)                                                                                      | A watermark exactly at `windowEnd - tolerance` is eligible; only an older value is stale   |
| P99 remains diagnostic below its independent sample threshold     | [policy tests](../packages/domain/src/policy.test.ts)                                                                                      | Adds an `INFO` violation but cannot independently change the verdict                       |
| Counters, rates, and latency percentiles are internally credible  | [policy implementation](../packages/domain/src/policy.ts) and its tests                                                                    | `errorRate == serverErrorCount / requestCount` within tolerance and `P50 <= P95 <= P99`    |
| Non-critical decisions obey the documented risk bands             | [policy tests](../packages/domain/src/policy.test.ts)                                                                                      | Demonstrates hold and rollback threshold calculations separately from hard rules           |
| Two overlapping deliveries do not both gather or persist evidence | [worker service tests](../apps/releaseguard-worker/src/analysis.service.test.ts)                                                           | Only the durable claimant queries telemetry and completes the run                          |
| A PostgreSQL unique-key race returns the existing run             | [API store test](../apps/releaseguard-api/src/analysis-request.store.test.ts)                                                              | Retries `P2002`/serialization conflicts and converges on the deterministic run             |
| A missing/incompatible run does not consume BullMQ retries        | [processor tests](../apps/releaseguard-worker/src/analysis.processor.test.ts)                                                              | Converts it to BullMQ `UnrecoverableError`                                                 |
| A ClickHouse failure does use bounded retries                     | [worker service and processor tests](../apps/releaseguard-worker/src/analysis.service.test.ts)                                             | Marks the run retryable and preserves the original transport error until the final attempt |
| SQL cannot be altered by a release ID                             | [telemetry repository tests](../apps/releaseguard-worker/src/telemetry.repository.test.ts)                                                 | An injection-like value is present only in `query_params`, never in SQL text               |

## Evidence integrity contract

ClickHouse computes the counters and error rate in the same grouped query, but
the policy layer treats all inputs as untrusted boundary data. Before applying a
risk rule it rejects a metric snapshot when any of these holds:

```text
requestCount or serverErrorCount is not a non-negative integer
serverErrorCount > requestCount
errorRate is non-finite, outside [0, 1], or inconsistent with error/request counts
any latency percentile is negative/non-finite
P50 > P95 or P95 > P99
baseline P95 is zero/non-positive when a relative P95 calculation is required
version is blank
```

This avoids a common dashboard-style error: accepting a displayed ratio and
counter as separate facts even though they cannot both be true. Rejection is a
non-retryable configuration/evidence failure, not an opportunity to substitute
a current default policy or silently coerce values.

## Failure classification and queue behavior

The classification is intentionally split between the service and the BullMQ
processor. The service can persist failure state for a claimed run. The processor
has the job-level responsibility to stop retrying immutable, malformed payloads
when no valid run can be claimed.

```text
ClickHouse unavailable ──> record retryable failure ──> throw ──> BullMQ backoff
last ClickHouse attempt ─> record terminal retryable failure ─> no rethrow
invalid policy ──────────> record terminal non-retryable failure ─> no rethrow
missing/invalid run ─────> UnrecoverableError ────────────────> no BullMQ retry
duplicate completed/busy ─> no write/query ───────────────────> success/no-op
```

The final-attempt flag is calculated from `job.attemptsMade + 1 >=
job.opts.attempts`. The processor has a direct test for that calculation, which
avoids off-by-one errors that otherwise leave a release indefinitely queued or
fail one attempt too early.

## Concurrency boundary

The in-memory unit test models the decision after PostgreSQL has issued a
single durable claim: one caller receives `claimed`, a concurrent caller gets
`busy`, and only the claimant contacts telemetry. The production invariant is
enforced in [the transactional store](../apps/releaseguard-worker/src/analysis.store.ts)
with serializable transactions, an expiring database claim, unique run/decision
constraints, and idempotent completion.

The API request-store test separately models a `P2002` unique-key race and
asserts that the retried transaction returns the run written by the competing
request. This is intentionally a unit proof of the retry branch, not evidence
that PostgreSQL's serializable behavior has been exercised locally.

## Typed telemetry evidence tests

The repository tests use a narrow ClickHouse query-client fake. They assert the
contract of the code that will run against the real Collector tables:

- every query uses `Timestamp >= windowStart` and `Timestamp < windowEnd`;
- release values are bound through ClickHouse `query_params`;
- duration is normalized from nanoseconds to milliseconds;
- canonical inventory operations are divided by distinct checkout traces;
- watermark strings with and without a trailing `Z` become UTC `Date` values;
- error-signature SQL uses only approved log attributes and never a body field.

The fake does not validate actual Collector column names, enum representations,
or ClickHouse query semantics. Those are the purpose of the Docker-backed
compatibility test; this distinction is recorded to prevent overstating what
the test suite proves.

## Required commands and remaining live tests

The completed local checks are:

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm verify:workspace
pnpm --filter @releaseguard/persistence prisma:validate
```

The Step 7 scenario matrix has completed the image, migration, stack startup,
and real trace-query portions of this list. The remaining deliberately
external-state verification is:

1. Build the exact API, worker, gateway, checkout, and inventory images.
2. Deploy reviewed PostgreSQL migrations against the pinned image.
3. Start Redis, ClickHouse, Collector, API, worker, and demo services.
4. Emit stable and candidate traffic, then run the typed queries against real
   `otel_traces` and `otel_logs`.
5. Redeliver an analysis job and prove one durable decision/report.
6. Stop ClickHouse or use a controlled unavailable endpoint to prove retry
   behavior with real BullMQ.

Until the remaining error-log, duplicate delivery, and live outage rows pass and
save their artifacts, ReleaseGuard can claim the verified scenario delivery
path—not complete integration coverage.
