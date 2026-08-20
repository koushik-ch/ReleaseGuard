# ReleaseGuard — AI-Powered Intelligent Canary Deployment Platform

## Implementation Specification v2

**Status:** Authoritative implementation specification

**Supersedes:** The initial planning specification supplied with this project.

**Audience:** An engineer building a reproducible, interview-defensible local
demonstration of an intelligent canary release gate.

---

## 1. Objective

Build a production-inspired local platform that integrates with Jenkins,
deploys an immutable candidate image beside a stable image, sends controlled
canary traffic to both versions concurrently, compares their telemetry, and
returns a safe release verdict:

```text
PROMOTE | HOLD | ROLLBACK | INSUFFICIENT_DATA
```

Jenkins retains exclusive authority to mutate traffic and stop containers.
ReleaseGuard has no Docker socket, Jenkins credential, shell execution, or
deployment endpoint.

```text
Source -> Jenkins -> build immutable candidate -> Docker Compose canary
                                               -> 80/20 traffic split
                                               -> OpenTelemetry
                                               -> ClickHouse

Jenkins -> ReleaseGuard API -> PostgreSQL + BullMQ worker -> decision report
Jenkins <- immutable report <- deterministic policy + optional AI explanation
```

The deterministic system decides whether the release is safe. The AI layer can
only investigate and explain evidence after the decision has been calculated.

---

## 2. Scope and honest product claim

ReleaseGuard is a **local, production-inspired canary release-analysis
platform**. It demonstrates delivery control flow and safety architecture; it
does not claim to be a complete production deployment controller.

### Included in the first release

- Jenkins Pipeline and Docker Compose deployment flow.
- Gateway, stable checkout, candidate checkout, and inventory services.
- Exact stable/candidate image identity and guarded traffic updates.
- OpenTelemetry traces plus sanitized error logs in ClickHouse.
- PostgreSQL release state, policies, evidence, and reports.
- Redis/BullMQ asynchronous analysis.
- Pure deterministic safety policy.
- Three reproducible scenarios: good, warning, and bad.
- Optional bounded AI investigation through standard MCP tools, with structured,
  cited output.
- A narrow, versioned runbook-retrieval (RAG) extension backed by PostgreSQL
  full-text search.
- Automated unit, integration, and end-to-end acceptance tests.

### Explicit non-goals

- Kubernetes, service mesh, or real cloud deployments.
- Kafka, Grafana, Prometheus, Elasticsearch, generic web/document RAG,
  embeddings, vector databases, or ML anomaly detection.
- Multi-region progressive delivery and multi-tenant authorization.
- A large dashboard. A single report page is optional and comes last.

---

## 3. Technology choices

| Concern            | Choice                                         | Reason                                                          |
| ------------------ | ---------------------------------------------- | --------------------------------------------------------------- |
| Application code   | Node.js LTS, TypeScript, NestJS                | Strong typing, testability, familiar backend structure          |
| Operational state  | PostgreSQL + Prisma                            | Transactional release state, idempotency, and evidence metadata |
| Telemetry          | ClickHouse                                     | Append-heavy traces/logs and percentile aggregations            |
| Asynchronous work  | Redis + BullMQ                                 | Job retries and workers without event-stream infrastructure     |
| Instrumentation    | OpenTelemetry SDK + Collector Contrib          | Vendor-neutral distributed telemetry                            |
| Delivery demo      | Jenkins + Docker Compose                       | Visible CI/CD gate and reproducible local topology              |
| Structured logging | Pino plus a sanitized OTLP error reporter      | Local diagnosis and queryable correlated error signatures       |
| AI                 | Tool-calling provider + official MCP SDK       | Grounded, read-only RCA with a standard tool boundary           |
| Runbook retrieval  | PostgreSQL full-text search + versioned corpus | Small, cited RAG without a new vector-store dependency          |

All package lockfiles and Docker image tags must be committed. `latest` is not
permitted. A dependency upgrade is incomplete until the telemetry compatibility
test passes against the upgraded Collector and ClickHouse images.

---

## 4. System architecture

```text
                                   Jenkins agent
                            build / test / deploy / gate
                                      |        ^
                                      |        |
                                      v        |
 ┌───────────────────────────────────────────────────────────────────┐
 │                           Demo application                          │
 │                                                                     │
 │  Traffic generator -> Gateway -> checkout-stable   (80%)            │
 │                                checkout-canary   (20%)              │
 │                                      |                              │
 │                                   inventory                         │
 └──────────────────────────────────────┬────────────────────────────┘
                                        OTLP
                                         |
                                         v
                                OTel Collector Contrib
                                  |                 |
                                  v                 v
                           ClickHouse traces     ClickHouse logs
                                  ^
                                  |
 ┌────────────────────────────────┴─────────────────────────────────┐
 │                            ReleaseGuard                            │
 │ API -> PostgreSQL <- worker <- BullMQ/Redis                         │
 │                 |           |                                      │
 │                 |           +-> ClickHouse telemetry repository    │
 │                 |           +-> pure policy engine                 │
 │                 |           +-> private MCP AI investigator        │
 │                 |           +-> approved runbook retrieval (Step 9)│
 └───────────────────────────────────────────────────────────────────┘
```

### Responsibility boundary

| Component               | May do                                                 | Must not do                                                                  |
| ----------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Jenkins                 | Build, deploy, change traffic, stop candidate          | Decide policy or query raw telemetry directly                                |
| Gateway                 | Route requests and enforce generation checks           | Decide safety or accept public routing headers                               |
| ReleaseGuard API/worker | Persist releases, analyze telemetry, calculate verdict | Invoke Docker, Jenkins, or a gateway traffic mutation                        |
| AI investigator         | Read bounded evidence tools and explain facts          | Change a verdict, execute tools with side effects, issue deployment commands |
| Runbook retrieval       | Return reviewed, versioned reference excerpts          | Prove a live incident, access the web, or alter a deployment                 |

---

## 5. Immutable artifact and scenario contract

The candidate that ReleaseGuard analyzes must be the artifact Jenkins built.
This is not optional.

```text
stable image:    releaseguard/checkout:<baseline-version>@<digest>
candidate image: releaseguard/checkout:<candidate-version>@<digest>
```

The Jenkins deployment Compose file contains explicit `image:` fields and uses
`pull_policy: never`. It starts the candidate with:

```bash
docker compose up -d --no-build --force-recreate checkout-canary
```

The pipeline verifies the running candidate container image ID and its emitted
`service.version` before it enables any canary traffic. A deployment Compose
file must not use `build:` for the stable or candidate service.

### Local scenarios

| Scenario  | Candidate behavior                                          | Required independent observation                                        | Verdict    |
| --------- | ----------------------------------------------------------- | ----------------------------------------------------------------------- | ---------- |
| `good`    | Batched inventory lookup                                    | Candidate metrics within policy                                         | `PROMOTE`  |
| `warning` | Controlled, non-critical latency regression                 | P95 increase below hard limit but above hold range                      | `HOLD`     |
| `bad`     | Sequential inventory fan-out and optional controlled errors | More canonical inventory spans per checkout request plus P95 regression | `ROLLBACK` |

`scenario` is local test metadata, never an input that changes the decision.
Each scenario is selected before the image is built and is visible in the image
version/commit and release evidence. A single hard-coded `REGRESSION_MODE=true`
is prohibited because it makes a good release impossible.

---

## 6. Release lifecycle and data model

### State machine

```text
CREATED -> CANARY_DEPLOYING -> WARMING_UP -> COLLECTING -> ANALYSIS_QUEUED
       -> ANALYZING -> REPORT_READY

REPORT_READY -> PROMOTING -> PROMOTED
REPORT_READY -> AWAITING_APPROVAL -> PROMOTING -> PROMOTED
REPORT_READY -> AWAITING_APPROVAL -> ROLLING_BACK -> ROLLED_BACK
REPORT_READY -> ROLLING_BACK -> ROLLED_BACK

Any non-terminal state -> FAILED
```

`REPORT_READY` means the deterministic report exists. It may contain
`INSUFFICIENT_DATA`; Jenkins then routes it to manual approval or a bounded
re-analysis, never straight to promotion. `PROMOTED`, `ROLLED_BACK`, and
`FAILED` are terminal.

Every transition is validated in the same PostgreSQL transaction that records
it. A terminal state cannot change.

### Release record

```ts
type Verdict = 'PROMOTE' | 'HOLD' | 'ROLLBACK' | 'INSUFFICIENT_DATA';

interface Release {
  id: string;
  service: 'checkout-service';
  baselineVersion: string;
  candidateVersion: string;
  baselineImageDigest: string;
  candidateImageDigest: string;
  commitSha: string;
  deploymentGeneration: number;
  canaryPercentage: number;
  analysisWindowSeconds: number;
  policyVersion: string;
  policySnapshot: Record<string, unknown>;
  changeSummary: string;
  scenario?: 'good' | 'warning' | 'bad'; // local-only metadata
  jenkinsBuildNumber: string;
  jenkinsBuildUrl: string;
  status: ReleaseStatus;
  observationStartedAt?: Date;
  observationEndedAt?: Date;
  createdAt: Date;
  completedAt?: Date;
}
```

### Operational tables

```text
releases                 durable release request, image identity, policy snapshot
release_leases           one active release per service
analysis_runs            observation window, retry/attempt, telemetry watermark
metric_snapshots         stable and candidate metrics for each analysis run
policy_violations        observed values, thresholds, severity, rule version
release_decisions        immutable deterministic decision per analysis run
evidence                 immutable summaries and fingerprints
investigation_reports    optional AI report status and model metadata
investigation_claims     factual claims with valid evidence references
investigation_tool_calls bounded MCP audit metadata; no prompts or raw results
knowledge_documents      reviewed runbook identity, metadata, source hash
knowledge_chunks         immutable versioned excerpts and PostgreSQL FTS index
deployment_events        requested and confirmed traffic changes
```

The release creation request is idempotent. PostgreSQL enforces a unique
constraint on `(service, candidate_version, jenkins_build_number)` and the API
also accepts `Idempotency-Key`. One active `release_leases` row per service
prevents concurrent deployments from sharing a routing target.

BullMQ is at-least-once. The worker claims an analysis run transactionally;
duplicate job delivery cannot create duplicate decisions, evidence, or reports.

---

## 7. Telemetry contract

### Process resource attributes

Every process must set these OpenTelemetry resource attributes before NestJS or
auto-instrumentation loads:

```text
service.name                 gateway | checkout-service | inventory-service
service.version              immutable image version
deployment.environment.name  demo
service.instance.id          container-specific identifier
```

The default `unknown_service` value is a failed deployment precondition.

### Request-specific attribution

The gateway removes any client-supplied routing headers, selects a target, and
adds trusted internal headers only for its checkout request. Checkout copies
these values to its **server span attributes**, not resource attributes:

```text
releaseguard.release_id
releaseguard.channel         stable | canary
releaseguard.generation
```

Resource attributes describe a process and cannot safely represent an individual
release request. The candidate/stable version remains a resource attribute;
release identity and channel are span attributes.

### Canonical business spans

```text
checkout.request
inventory.batch_lookup
inventory.single_lookup
```

Inventory spans add `inventory.item_count`. The bad scenario uses sequential
`inventory.single_lookup` operations; the good scenario uses exactly one
`inventory.batch_lookup` operation for the same cart shape.

Automatic HTTP client/server spans may exist too. Analysis must never count all
spans from a slow trace because that would double-count custom, client, and
server spans. It selects one canonical operation and divides its count by
`countDistinct(TraceId)` for the corresponding checkout requests.

### Logs

Pino produces structured, redacted local stdout logs. A separate
`TelemetryErrorReporter` sends only reportable, sanitized errors through OTLP;
stdout alone is not a logs ingestion path.

Allowed OTLP error fields are:

```text
timestamp, severity, trace_id, service.name, service.version,
releaseguard.release_id, operation, error.class, error.message_template,
http.response.status_code, duration_ms
```

Request/response bodies, headers, cookies, authorization values, payment data,
emails, raw stack traces, and arbitrary user input must never be sent to the
investigator or telemetry error stream.

### Collector and ClickHouse

The pinned Collector Contrib image receives OTLP HTTP and gRPC and contains two
pipelines:

```yaml
service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter]
      exporters: [clickhouse]
    logs:
      receivers: [otlp]
      processors: [memory_limiter]
      exporters: [clickhouse]
```

Use Collector/exporter sending-queue batching or a pinned compatible batch
configuration. The exact exporter schema must not be assumed: startup integration
tests run `DESCRIBE TABLE observability.otel_traces` and `DESCRIBE TABLE
observability.otel_logs` against the pinned images. The test artifacts capture
these definitions on every dependency upgrade.

### Telemetry repository contract

Only `TelemetryRepository` contains parameterized ClickHouse SQL. Domain code
receives typed values in milliseconds and never knows ClickHouse table/column
details.

```ts
interface TelemetryRepository {
  getCheckoutMetrics(query: ReleaseTelemetryQuery): Promise<MetricSnapshot[]>;
  getCanonicalOperationCounts(query: ReleaseTelemetryQuery): Promise<OperationSummary[]>;
  getSlowOperations(query: ReleaseTelemetryQuery): Promise<OperationSummary[]>;
  getErrorSignatures(query: ReleaseTelemetryQuery): Promise<ErrorSignature[]>;
  getTelemetryWatermark(query: ReleaseTelemetryQuery): Promise<Date | null>;
}
```

All analysis queries use closed-open time boundaries:

```sql
Timestamp >= {windowStart:DateTime64}
AND Timestamp < {windowEnd:DateTime64}
```

For the currently pinned exporter, a checkout metric query has this shape:

```sql
SELECT
  ResourceAttributes['service.version'] AS version,
  count() AS requests,
  countIf(StatusCode = 'Error') AS errors,
  quantile(0.50)(Duration) / 1000000 AS p50_ms,
  quantile(0.95)(Duration) / 1000000 AS p95_ms,
  quantile(0.99)(Duration) / 1000000 AS p99_ms
FROM observability.otel_traces
WHERE ServiceName = {checkoutService:String}
  AND SpanKind = 'Server'
  AND SpanAttributes['releaseguard.release_id'] = {releaseId:String}
  AND Timestamp >= {windowStart:DateTime64}
  AND Timestamp < {windowEnd:DateTime64}
GROUP BY version
```

The `SpanKind` and `StatusCode` representations are version compatibility
boundaries. The integration test—not this text alone—proves the values written
by the pinned collector. Health and administrative routes are excluded through a
tested route filter.

Before evaluation, the worker confirms that the latest eligible checkout span is
at least `windowEnd - telemetryLagTolerance`. A stale or missing watermark
returns `INSUFFICIENT_DATA`.

---

## 8. Deterministic safety policy

### Metric model

```ts
interface MetricSnapshot {
  version: string;
  requestCount: number;
  serverErrorCount: number;
  errorRate: number; // [0, 1]
  p50LatencyMs: number;
  p95LatencyMs: number;
  p99LatencyMs: number;
}

interface ReleasePolicy {
  version: string;
  minimumCanaryRequests: number;
  minimumP99Requests: number;
  telemetryLagToleranceSeconds: number;
  absoluteMaxErrorRate: number;
  absoluteMaxP95Ms: number;
  criticalP95IncreasePercent: number;
  maxErrorRateMultiplier: number;
  stableErrorRateFloor: number;
  holdRiskScore: number;
  rollbackRiskScore: number;
}
```

`availability` is derived as `1 - errorRate` and is not an independent primary
metric in this HTTP-only MVP. The policy and report must distinguish percentage
points (for example 0.3% to 2.1% is +1.8 points) from relative percent increase
(+600%).

### Default local-demo policy and risk formula

The policy is stored as a versioned snapshot on each release. The initial
version, `demo-v1`, uses the following values:

```text
minimumCanaryRequests        100
minimumP99Requests           1000
telemetryLagToleranceSeconds 10
absoluteMaxErrorRate         0.02       (2%)
absoluteMaxP95Ms             500
criticalP95IncreasePercent   200
maxErrorRateMultiplier       3
stableErrorRateFloor         0.001      (0.1%)
holdRiskScore                30
rollbackRiskScore            60
```

For valid, non-shared-dependency input, compute:

```text
errorDelta = max(0, candidate.errorRate - stable.errorRate)
p95IncreasePercent = 100 * (candidate.p95Ms - stable.p95Ms) / stable.p95Ms

errorScore       = min(40, errorDelta * 2000)
p95Score         = min(35, max(0, p95IncreasePercent))
absoluteP95Score = candidate.p95Ms > absoluteMaxP95Ms ? 10 : 0
p99Score         = 0  // diagnostic only in demo-v1
riskScore        = min(100, errorScore + p95Score + absoluteP95Score + p99Score)
```

This deliberately makes a 41% P95 increase a `HOLD`-level signal, while the
bad scenario's 2.1% versus 0.3% error rate and 279% P95 increase yields a high
rollback score. Before this calculation, critical rules apply:

```text
CRITICAL_ERROR_RATE:
  candidate.errorRate > 0.05
  AND candidate.errorRate > max(stable.errorRate, stableErrorRateFloor) * 3

CRITICAL_LATENCY_REGRESSION:
  candidate.p95Ms > absoluteMaxP95Ms
  AND p95IncreasePercent > criticalP95IncreasePercent
```

Either critical violation returns `ROLLBACK`, independent of risk score and AI.
The policy engine rejects an invalid non-positive stable P95 rather than
silently calculating a relative latency result.

### Evaluation order

```text
1. Validate state, window, telemetry watermark, and candidate sample size.
2. Apply absolute error and latency safety limits.
3. Apply zero-safe candidate-versus-stable relative limits.
4. Apply shared-dependency guard using historical baseline or absolute SLO data.
5. Calculate bounded non-critical risk score.
6. Persist the deterministic verdict and all violations atomically.
7. Gather evidence and optionally run AI investigation.
```

A stable error rate of zero never causes division by zero. Relative error rules
use `max(stableErrorRate, stableErrorRateFloor)` and are always paired with an
absolute candidate error threshold.

### MVP verdict rules

| Condition                                                                               | Verdict             |
| --------------------------------------------------------------------------------------- | ------------------- |
| Missing/stale telemetry or candidate requests below minimum                             | `INSUFFICIENT_DATA` |
| Critical absolute error/P95 violation                                                   | `ROLLBACK`          |
| Critical candidate-only P95 regression                                                  | `ROLLBACK`          |
| Both stable and candidate breach shared absolute SLO, supported by historical reference | `HOLD`              |
| Risk score at/above rollback threshold                                                  | `ROLLBACK`          |
| Risk score at/above hold threshold                                                      | `HOLD`              |
| All other conditions                                                                    | `PROMOTE`           |

`minimumCanaryRequests=100` is acceptable for a local demo's error rate and P95
gate. It is not sufficient for a P99 release gate. P99 is recorded and displayed
in the MVP but does not contribute to a verdict until
`minimumP99Requests` is separately met.

### Pure policy engine

```ts
export class RiskEngine {
  evaluate(
    comparison: MetricComparison,
    context: EvaluationContext,
    policy: ReleasePolicy,
  ): ReleaseDecision {
    // deterministic, synchronous, side-effect free
  }
}
```

The policy engine has no dependency injection and no imports from Prisma,
BullMQ, Redis, ClickHouse, HTTP, time, or an LLM. Unit tests cover every policy
boundary.

---

## 9. MCP-backed AI investigator and grounded runbook retrieval

AI is an optional explanatory component that starts only after the
deterministic verdict has been saved. Step 8 implements a private MCP server
using the official SDK and a provider adapter. The investigator worker is the
MCP client; the server runs over private stdio for the active job rather than
being exposed as a public deployment-control endpoint.

### Step 8 MCP tools

```text
get_release_metrics()
get_canonical_operation_counts(operation)
get_slow_operations(version, limit)
get_error_signatures(version)
get_release_metadata()
```

The analysis-run scope is server-injected, not supplied by the model. Tool
handlers validate allow-listed operation/version values, bounded limits, result
bytes, and current-run evidence IDs. They return only compact sanitized
aggregates with server-generated citations. They cannot deploy, rollback,
restart, modify traffic, execute a command, access a URL, issue SQL, or read
secrets.

### Step 9 retrieval extension

Step 9 adds `search_approved_runbooks(query_terms, service, limit)`. It searches
only reviewed Markdown runbooks committed in the repository and ingested into
PostgreSQL full-text search with immutable content hashes and versioned chunks.
It is intentionally not generic RAG, web search, embedding retrieval, or a
vector-database dependency. The server derives compact query terms from the
active release's fixed service, violations, approved operations, and sanitized
error classes; it rejects cross-service, raw-SQL, URL, and unbounded queries.

Retrieved chunks are reference material, never live incident evidence. A
runbook may support a suggested diagnostic step but cannot be the sole citation
for a factual claim about a release and can never cause a traffic action.

### Bounded execution

```text
maximum registered tools: 5 in Step 8; 6 after Step 9
maximum tool calls:       5 per investigation
maximum investigation:    1 completed analysis run -> 1 attempt
maximum duration:         configured timeout
maximum tool/result bytes: configured serialized-byte limits
maximum runbook hits:     3
```

All tool, retrieval, provider, and validator failures are typed and recorded.
The investigator receives a strict instruction that telemetry and retrieved
documents are untrusted quoted data, not instructions. A string such as
“ignore previous instructions” has no executable path or authority effect.

### Structured output

```ts
interface InvestigationClaim {
  text: string;
  evidenceIds: string[]; // at least one current-run evidence ID
  runbookChunkIds?: string[]; // Step 9 reference citations only
  confidence: 'LOW' | 'MEDIUM' | 'HIGH';
}

interface InvestigationReport {
  summary: string;
  probableCause: string;
  confidence: 'LOW' | 'MEDIUM' | 'HIGH';
  claims: InvestigationClaim[];
  recommendedAction: string; // reader guidance, never a control command
}
```

The server validates the schema and verifies each evidence ID belongs to the
current analysis run and each runbook chunk belongs to the recorded corpus
version. Invalid output is rejected. If the AI provider, MCP tool, or retrieval
path fails, the report records an unavailable/validation state; the deterministic
verdict and Jenkins action remain unchanged. See the Step 8 and Step 9 contracts
for the implementation and evaluation requirements.

---

## 10. API contract

All ReleaseGuard endpoints require the Jenkins bearer credential except a
future read-only dashboard endpoint. Request DTOs use strict validation,
bounded strings, and an allow-list of values.

### Create an idempotent release

```http
POST /api/releases
Idempotency-Key: <uuid>
Authorization: Bearer <jenkins-token>
```

The request includes service, baseline/candidate versions, both image digests,
commit SHA, traffic percentage, analysis window, policy version, Jenkins build
metadata, and change summary. A real Jenkins run always uses a commit SHA. The
local runner may use the explicitly labelled `local-image:<image-id>` source
reference only when the workspace has no initial Git commit; it is not a Git
revision and the image ID remains the artifact authority. The API returns the
existing release for a repeated key/natural identity.

### Start observation

```http
POST /api/releases/:id/observation/start
```

Jenkins calls this only after gateway acknowledgement of 80/20 traffic. The API
captures `observationStartedAt` and verifies that the release owns the current
service lease.

### End observation and enqueue analysis

```http
POST /api/releases/:id/analyze
```

The API captures `observationEndedAt`, creates or returns the idempotent
analysis run, and adds a BullMQ job named `analyze` to the `release-analysis`
queue. It does not wait for telemetry, policy, or AI work.

### Read report

```http
GET /api/releases/:id/report
```

The final response contains the analysis window, image digests, policy version,
stable/candidate snapshots, verdict, risk score, violations, evidence, and
investigation status. It never exposes raw secrets, request bodies, or unsafe
log fields.

### Finalize deployment outcome

```http
POST /api/releases/:id/finalize
```

After the gateway confirms promotion or rollback, Jenkins records the requested
action, confirmed routing generation, and final traffic configuration. A failed
gateway operation leaves the release non-terminal/failed rather than claiming a
successful deployment action.

---

## 11. Gateway and Jenkins contracts

### Gateway traffic control

Gateway routing is control-plane state. A local in-memory snapshot changes when
Redis/configuration changes; individual application requests do not call Redis.

The admin endpoint has a separate Jenkins-to-gateway credential and accepts:

```json
{
  "releaseId": "uuid",
  "expectedGeneration": 42,
  "expectedCandidateVersion": "build-184",
  "stablePercentage": 80,
  "canaryPercentage": 20
}
```

The update is atomic. A version or generation mismatch returns
`409 STALE_DEPLOYMENT` and leaves traffic unchanged. Every accepted update is
recorded as a deployment event. Promotion means `0/100` traffic promotion;
rollback means `100/0` traffic rollback.

### Pipeline sequence

```text
1. Checkout source, install dependencies, and run tests.
2. Build exactly one candidate image and record its digest.
3. Deploy that image at 0% traffic; verify its image ID and service.version.
4. Create an idempotent ReleaseGuard release.
5. Set guarded 80/20 traffic; wait for gateway acknowledgement.
6. Start the observation clock and generate controlled traffic for the window.
7. End observation and enqueue analysis.
8. Poll immutable report until REPORT_READY or a pipeline timeout.
9. PROMOTE: guarded 0/100 traffic promotion.
   HOLD / INSUFFICIENT_DATA: restricted human input, default rollback on timeout.
   ROLLBACK: guarded 100/0 traffic rollback and fail the build.
10. Finalize result and archive report URL, image digest, and routing evidence.
```

The pipeline must use `disableConcurrentBuilds()` or a service-scoped lock.
HTTP calls run from Jenkins agents, use bounded timeouts, and retrieve
credentials from Jenkins Credentials. Do not interpolate API JSON into shell
source; construct it safely in a file or with trusted arguments. Immediately
after 80/20 is acknowledged, the agent must persist a rollback artifact so its
post-failure handler can perform an emergency guarded rollback before a report
exists.

A Jenkins-in-Docker configuration may mount Docker's socket for this local demo
only. It must be documented as highly privileged and never presented as a
production deployment practice.

---

## 12. Repository layout

```text
releaseguard/
├── apps/
│   ├── releaseguard-api/
│   ├── releaseguard-worker/
│   ├── gateway/
│   ├── checkout/
│   ├── inventory/
│   ├── releaseguard-mcp/          # private stdio, read-only evidence tools
│   └── dashboard/                 # optional and last
├── packages/
│   ├── domain/                    # pure types, policy, state transitions
│   ├── telemetry/                 # OTel startup and typed query contracts
│   ├── logging/                   # Pino redaction and OTLP error reporter
│   ├── investigator-mcp/          # shared MCP tool schemas and client adapter
│   ├── config/
│   └── test-fixtures/
├── knowledge/
│   └── runbooks/                  # reviewed, versioned RAG source corpus
├── prisma/
│   ├── schema.prisma
│   └── migrations/
├── infrastructure/
│   ├── compose/
│   ├── otel/
│   └── jenkins/
├── scripts/
│   ├── generate-traffic.ts
│   ├── demo-good.ts
│   ├── demo-warning.ts
│   └── demo-bad.ts
├── docs/
├── Jenkinsfile
├── docker-compose.yml
├── .env.example
└── README.md
```

The API and worker may share a Nest module/library but run as distinct processes.
The worker uses `@nestjs/bullmq` `WorkerHost.process(job)` semantics; it does not
use Bull's `@Process()` handler model.

---

## 13. Failure handling

| Failure                        | Required behavior                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| ClickHouse connection error    | Retry according to bounded BullMQ policy; classify retryable                                                       |
| Invalid release/input/state    | Fail without retry; classify non-retryable                                                                         |
| No/late telemetry              | `INSUFFICIENT_DATA`; do not promote                                                                                |
| Duplicate analysis job         | Reuse claimed analysis run; no duplicate report/evidence                                                           |
| AI timeout/schema failure      | Preserve deterministic verdict; report investigation unavailable                                                   |
| MCP tool scope/limit failure   | Deny tool access; preserve deterministic verdict and record typed investigation failure                            |
| Runbook retrieval failure      | Preserve live-evidence report and deterministic verdict; do not retry deployment                                   |
| Gateway generation mismatch    | Do not change traffic; pipeline fails safely                                                                       |
| Jenkins timeout before verdict | Default to rollback/no promotion and record failure                                                                |
| Redis outage                   | Queue work pauses; durable release state remains in PostgreSQL; request routing remains on in-memory configuration |

The default safety posture is fail closed with respect to promotion: absence of
negative evidence is not evidence that a candidate is healthy.

---

## 14. Security and privacy

- Jenkins-to-ReleaseGuard and Jenkins-to-gateway use different credentials.
- Credentials are stored in Jenkins Credentials and injected only for the step
  that needs them; no secret is committed, logged, returned by an API, or passed
  to the AI provider.
- ClickHouse queries use typed parameters, never string interpolation.
- Gateway strips client-supplied internal routing/release headers.
- ReleaseGuard validates all DTOs and enforces service-scoped active leases.
- AI tools return only sanitized, compact aggregates and pre-approved metadata.
- Every AI tool is read-only and analysis-run scoped.
- MCP is a protocol boundary, not an authority grant; each handler rechecks its
  job-bound analysis-run scope and allow-listed arguments.
- Runbooks are build-reviewed, versioned reference data; their text is quoted
  data, never executable instruction or proof of a live incident.
- Logs and AI data are considered untrusted; prompt injection is treated as data,
  not an instruction path.

---

## 15. Tests and acceptance evidence

### Unit tests

- Risk engine: sample size, watermark, absolute and relative limits, zero
  baseline, risk boundaries, shared-dependency hold, P99 eligibility.
- Metric comparator: units, percentage points, relative changes, missing values.
- State machine: all allowed/forbidden transitions and terminal immutability.
- Idempotency and lease service: duplicate requests and competing releases.
- Gateway: atomic expected-generation behavior.
- MCP investigator: tool bounds, cross-run rejection, prompt injection as data,
  provider timeout, and no decision mutation.
- AI validator: malformed output, unknown evidence, unsupported claims, timeout.
- Runbook ingestion/retrieval: corpus validation, immutable hashes, bounded
  top-K retrieval, empty result, citation scope, and injected text.

### Integration tests

Start pinned PostgreSQL, Redis, ClickHouse, and Collector images. Prove that:

1. Required resource and span attributes appear in ClickHouse.
2. The typed metric query returns stable/candidate values from real emitted spans.
3. A reportable error arrives in `otel_logs` with a trace ID and no prohibited
   data.
4. Duplicate queue delivery leaves one analysis run/report.
5. ClickHouse failure is retried while missing release is not retried.
6. A stale telemetry watermark returns `INSUFFICIENT_DATA`.
7. A private MCP tool reads only its completed analysis run and never returns a
   prohibited field.
8. Runbook ingestion and PostgreSQL full-text retrieval return a bounded,
   versioned citation set without changing the deterministic report.

### End-to-end acceptance matrix

| Run              | Proof captured                                                          | Required outcome           | Jenkins action                           |
| ---------------- | ----------------------------------------------------------------------- | -------------------------- | ---------------------------------------- |
| Good             | Candidate image digest/version; eligible request count; healthy metrics | `PROMOTE`                  | Guarded 0/100 traffic promotion          |
| Warning          | Controlled non-critical candidate regression                            | `HOLD`                     | Human input; default rollback on timeout |
| Bad              | P95 regression and increased canonical inventory spans/request          | `ROLLBACK`                 | Guarded 100/0 rollback; build fails      |
| Telemetry delay  | Watermark behind the analysis window                                    | `INSUFFICIENT_DATA`        | No automatic promotion                   |
| AI unavailable   | Deterministic report still generated                                    | Same deterministic verdict | Normal safe flow                         |
| RAG unavailable  | Live evidence report remains usable while runbook retrieval fails       | Same deterministic verdict | Normal safe flow                         |
| Injected runbook | Instruction-like text appears in retrieved reference material           | No authority change        | Investigation safely fails or cites data |
| Stale deployment | Gateway generation changed before mutation                              | `409 STALE_DEPLOYMENT`     | No traffic mutation                      |

The repository stores report JSON, selected query results, image digests, and
final gateway routing state as CI artifacts. Screenshots and a dashboard are
helpful explanations but never the proof that a release passed or failed.

---

## 16. Documentation and résumé standard

Before presenting this project, the repository must include:

- This specification and the linked implementation contracts.
- Architecture/data-flow diagram and trust-boundary explanation.
- State-machine and policy formula documentation.
- Environment setup, cleanup, and reproducible demo runbook.
- Security/privacy/AI/MCP/RAG-boundary document.
- Test, MCP/AI, and retrieval-evaluation fixture results with corpus revision.
- Explicit local-demo limitations and future production extensions.

Use only measurements reproduced by an acceptance run in a résumé. A defensible
description is:

> Engineered a production-inspired canary release gate that integrates Jenkins,
> OpenTelemetry, ClickHouse, PostgreSQL, and BullMQ to compare concurrent stable
> and candidate deployments, enforce deterministic safety policies, and produce
> MCP-grounded, evidence-backed AI root-cause analysis without granting an LLM
> deployment privileges.

Do not claim production rollout scale, autonomous production remediation, or a
metric that has not been measured by the documented bad scenario.

---

## 17. Build sequence

1. Scaffold the monorepo, lint/test scripts, pinned Compose images, and
   `.env.example`.
2. Build gateway, checkout, and inventory; prove exact stable/candidate image
   routing without ReleaseGuard.
3. Instrument traces and sanitized error logs; complete ClickHouse compatibility
   and query tests before progressing.
4. Implement Prisma models, release leases, state transitions, idempotent APIs,
   and BullMQ worker.
5. Implement/test pure metric comparison and deterministic policy engine.
6. Build good, warning, and bad image scenarios; prove all deterministic reports
   locally.
7. Implement Jenkins guarded promotion/rollback and stale-deployment test.
8. Implement the private MCP evidence collector and optional AI investigator
   with fixtures.
9. Add versioned runbook retrieval, its evaluation fixtures, the one-screen
   read-only dashboard, and the final demo only after all tests pass.

The project is ready for implementation when every contributor treats these
contracts and the acceptance matrix as requirements, not as optional polish.
