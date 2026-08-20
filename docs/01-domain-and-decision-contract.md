# Domain and Decision Contract

## Design rules

1. The decision is deterministic and is persisted before AI investigation.
2. Every operation is scoped to one immutable `releaseId` and one generation.
3. Queue delivery is at-least-once; database effects must be idempotent.
4. A lack of telemetry is never interpreted as evidence of health.
5. The policy engine is pure TypeScript with no network, clock, database, Redis,
   or LLM dependency.

## Release state machine

```text
CREATED -> CANARY_DEPLOYING -> WARMING_UP -> COLLECTING -> ANALYSIS_QUEUED
       -> ANALYZING -> REPORT_READY

REPORT_READY -> PROMOTING -> PROMOTED
REPORT_READY -> AWAITING_APPROVAL -> PROMOTING -> PROMOTED
REPORT_READY -> AWAITING_APPROVAL -> ROLLING_BACK -> ROLLED_BACK
REPORT_READY -> ROLLING_BACK -> ROLLED_BACK

Any non-terminal state -> ROLLING_BACK -> ROLLED_BACK  (emergency evacuation)
Any non-terminal state -> FAILED                         (when no safe confirmation is possible)
```

`REPORT_READY` means that the deterministic decision exists. Its verdict may be
`INSUFFICIENT_DATA`; that verdict routes Jenkins to `AWAITING_APPROVAL` or an
explicitly configured re-analysis, never directly to promotion.

Only `PROMOTED`, `ROLLED_BACK`, and `FAILED` are terminal. Transition checks run
in the same PostgreSQL transaction as the state update.

## Core data contract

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
  scenario?: 'good' | 'warning' | 'bad'; // local demo only
  changeSummary: string;
  jenkinsBuildNumber: string;
  jenkinsBuildUrl: string;
  status: ReleaseStatus;
  createdAt: Date;
  observationStartedAt?: Date;
  observationEndedAt?: Date;
}

interface AnalysisRun {
  id: string;
  releaseId: string;
  attempt: number;
  windowStart: Date;
  windowEnd: Date;
  telemetryWatermark: Date;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  failureKind?: 'RETRYABLE' | 'NON_RETRYABLE';
}

interface ReleaseDecision {
  verdict: Verdict;
  riskScore: number;
  policyVersion: string;
  violations: PolicyViolation[];
  reasons: string[];
}
```

The database has unique constraints on:

```text
(service, candidate_version, jenkins_build_number)
(analysis_run_id, evidence_fingerprint)
(analysis_run_id) for the final release decision
```

The API accepts an `Idempotency-Key` as well as the natural release uniqueness
key. Repeating a request returns the existing release or analysis run.

`commitSha` is a Git commit SHA in Jenkins. The local runner has one explicit
exception for a newly initialized workspace with no commit: it stores
`local-image:<64-hex-image-id>`. This is never presented as a Git revision; the
candidate image ID remains the authoritative local artifact identity.

## Policy inputs and units

All measurements use a closed-open window: `timestamp >= windowStart AND
timestamp < windowEnd`. Duration arrives from ClickHouse in nanoseconds and is
converted to milliseconds in the telemetry repository. No other layer sees a
ClickHouse duration.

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
  absoluteMaxErrorRate: number;
  absoluteMaxP95Ms: number;
  criticalP95IncreasePercent: number;
  maxErrorRateMultiplier: number;
  holdRiskScore: number;
  rollbackRiskScore: number;
}
```

`availability` is not stored as an independent primary metric because, for this
HTTP-only MVP, it is derived as `1 - errorRate`. The comparison explicitly
distinguishes percentage points from a relative percentage increase.

## Deterministic evaluation order

```text
1. Verify the telemetry watermark covers the end of the observation window.
2. Verify candidate requests meet the minimum sample requirement.
3. Evaluate absolute safety limits.
4. Evaluate candidate-versus-stable relative limits with zero-safe arithmetic.
5. Add non-critical risk components.
6. Apply a shared-dependency guard when both versions violate an absolute SLO.
7. Produce one immutable verdict and violations list.
```

Zero-safe error-rate arithmetic is required. A stable error rate of zero never
causes division by zero: relative-error rules use a policy-defined denominator
floor and are always paired with an absolute threshold.

### Verdict rules for the MVP

| Condition                                                                   | Verdict             |
| --------------------------------------------------------------------------- | ------------------- |
| Telemetry watermark is stale or candidate request count is below minimum    | `INSUFFICIENT_DATA` |
| Critical absolute error/P95 limit or critical candidate-only P95 regression | `ROLLBACK`          |
| Shared dependency guard identifies both versions as unhealthy               | `HOLD`              |
| Risk score is at or above `rollbackRiskScore`                               | `ROLLBACK`          |
| Risk score is at or above `holdRiskScore`                                   | `HOLD`              |
| Otherwise                                                                   | `PROMOTE`           |

The shared dependency guard is deterministic: it needs a historical stable
reference window or an explicit absolute SLO violation. AI may describe this
condition but cannot cause it.

## Evidence and investigation contract

Each evidence item belongs to one `analysisRun`, is immutable, and is generated
by the server:

```ts
interface Evidence {
  id: string;
  analysisRunId: string;
  fingerprint: string;
  type: 'METRIC' | 'TRACE' | 'LOG' | 'DEPLOYMENT';
  title: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}

interface InvestigationClaim {
  text: string;
  evidenceIds: string[];
  confidence: 'LOW' | 'MEDIUM' | 'HIGH';
  // Step 9 only: supports a recommendation but never replaces live evidence.
  runbookChunkIds?: string[];
}
```

The investigator returns claims, not unsupported prose. Before persistence,
ReleaseGuard verifies that every cited ID belongs to the current analysis run and
that no tool result can request a mutating action. Step 8's MCP tools supply
only server-generated evidence; Step 9 may add citations to reviewed runbook
chunks, but a runbook cannot be the sole support for a factual release claim.
If the model fails, times out, or returns an invalid schema, the report records
`investigationStatus=UNAVAILABLE` and retains the deterministic decision.
