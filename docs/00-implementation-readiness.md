# Implementation Readiness and Scope

## Purpose

This document converts the initial ReleaseGuard design into an implementation
contract. It resolves issues that would otherwise make the demo deploy the wrong
artifact, lose logs, produce invalid decisions, or overstate what the system has
proved.

It is intentionally specific. A feature is not complete because a service
starts; it is complete only when the acceptance evidence in
[`04-acceptance-and-test-plan.md`](04-acceptance-and-test-plan.md) exists.

## Product boundary

ReleaseGuard is a **local, production-inspired canary deployment gate**. It
owns release records, telemetry analysis, policy evaluation, and explanation.
It does not own deployment credentials or call Docker, Jenkins, or the gateway
to mutate traffic. Jenkins is the only deployment actor.

```text
Jenkins -> builds immutable candidate image -> deploys candidate
                                             -> configures candidate traffic
                                             -> asks ReleaseGuard to analyze
ReleaseGuard -> reads PostgreSQL + ClickHouse -> persists immutable report
Jenkins -> reads report -> performs guarded promote / rollback action
```

## Authoritative first-release scope

| Area          | Included                                                                        | Explicitly excluded                                         |
| ------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Services      | Gateway, checkout stable, checkout canary, inventory                            | More application microservices                              |
| Routing       | Deterministic 80/20 split for one service                                       | Sticky sessions and mesh routing                            |
| Telemetry     | Traces and sanitized error logs in ClickHouse                                   | Full log aggregation and metrics back end                   |
| Decisions     | Sample protection, error rate, P95, P99 display, absolute/relative policy rules | ML anomaly detection                                        |
| Delivery      | Jenkins Pipeline plus Docker Compose                                            | Kubernetes and cloud delivery                               |
| Investigation | Bounded MCP evidence tools plus reviewed PostgreSQL runbook retrieval           | Generic RAG, embeddings, web search, autonomous remediation |
| UI            | JSON report plus one read-only evidence dashboard                               | A dashboard product or deployment console                   |

## Corrections that are mandatory

### 1. Candidate artifact identity

The candidate must be the image Jenkins has just built. A Compose service that
only has `build: ./apps/checkout` can silently build a different image or reuse
an old one. The deployment contract is therefore:

```text
stable image:    releaseguard/checkout:<baseline-version>
candidate image: releaseguard/checkout:<candidate-version>
```

The Compose deployment services use `image:` and `pull_policy: never`; the
Pipeline builds the candidate once and starts it with `--no-build`. The report
persists the candidate image tag and immutable image digest. The candidate
container must report the same version through `service.version`.

### 2. Scenario identity

The demo has three honest scenarios:

| Scenario  | Candidate behavior                                            | Expected verdict |
| --------- | ------------------------------------------------------------- | ---------------- |
| `good`    | Same batched inventory behavior as stable                     | `PROMOTE`        |
| `warning` | Controlled latency increase below hard thresholds             | `HOLD`           |
| `bad`     | Sequential inventory fan-out, with optional controlled errors | `ROLLBACK`       |

The scenario is a build-time or explicitly versioned deployment setting. It may
not be hard-coded as `REGRESSION_MODE=true` for every candidate. A report always
shows `scenario` as test metadata; production code must not expose this field as
an input.

### 3. One pinned compatibility set

All runtime versions are locked in Docker image tags and the Node lockfile.
There is one compatibility test that starts the pinned OpenTelemetry Collector
and ClickHouse, then runs `DESCRIBE TABLE observability.otel_traces`. SQL is
written and tested against that actual schema, rather than copied from a blog or
another collector release. Image tags must never use `latest`.

### 4. Logs have an ingestion path

Pino stdout alone is not an OpenTelemetry logs pipeline. Checkout and inventory
continue to use structured Pino logs for local Docker diagnosis. In addition, a
small `TelemetryErrorReporter` emits sanitized error records through OTLP to the
Collector. The Collector has both `traces` and `logs` pipelines to ClickHouse.
Only selected error fields are exported: message template, error class, HTTP
status, operation, trace ID, service identity, and duration. Request bodies,
headers, secrets, and customer data are prohibited.

### 5. BullMQ semantics

Use `@nestjs/bullmq` and a `WorkerHost` implementation. The queue is named
`release-analysis`; jobs are named `analyze`; the worker's `process(job)` method
switches on `job.name`. `@Process()` is not used. Retries are at-least-once, so
the worker must claim an `AnalysisRun` transactionally before writing evidence or
a final report.

### 6. Statistical safety

`minimumCanaryRequests=100` is sufficient to begin the local demonstration but
not to make P99 a release gate. In the MVP, error rate and P95 drive decisions;
P99 is persisted and displayed as diagnostic context. P99 may become a policy
input only after its separately documented minimum sample threshold is met.

### 7. Promotion meaning

In the local demo, promotion means traffic changes from stable/canary to
0/100. It does not pretend to rename or replace a deployment controller's
stable workload. The report and README use the phrase **traffic promotion**.
The next candidate rollout starts only after the active image/version has been
recorded as the baseline.

## Delivery order

1. Create the monorepo, lock tool/image versions, and document every environment
   variable in `.env.example`.
2. Build the demo services and prove exact candidate-image routing without
   ReleaseGuard.
3. Prove traces and sanitized errors arrive in ClickHouse.
4. Implement the release state machine, persistence, and idempotent analysis
   queue.
5. Implement and unit-test the pure deterministic policy engine.
6. Add Jenkins, stale-generation protection, and all three scenario runs.
7. Add evidence collection and the optional MCP-backed investigator.
8. Add versioned PostgreSQL full-text runbook retrieval and the read-only
   dashboard only after the command-line/Jenkins flow is proven. **Completed.**

## Completion bar

The first release is ready to show only when all automated acceptance checks pass
for `good`, `warning`, `bad`, telemetry failure, AI failure, and retrieval
failure. A manually edited database value, mock dashboard, or report that is
not tied to a Jenkins run does not qualify as a demo result.
