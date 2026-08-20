# ReleaseGuard

> An evidence-first canary-release control plane: deterministic policy decides whether a release is safe; AI explains the evidence without ever receiving deployment authority.

ReleaseGuard is a production-inspired local platform for evaluating a candidate deployment against a concurrently serving stable version. It turns OpenTelemetry data into an immutable release record, evaluates deterministic safety policy, and gives Jenkins one of four defensible outcomes:

`PROMOTE` · `HOLD` · `ROLLBACK` · `INSUFFICIENT_DATA`

The project is designed around a hard boundary that is often missing from AI-assisted operations tools:

> **Policy controls releases. AI investigates releases. Neither AI nor retrieval can promote, roll back, change traffic, or override policy.**

## Why this exists

A canary release is only useful when its outcome is trustworthy. A static threshold can miss context, an LLM can be helpful but non-deterministic, telemetry can arrive late, retries can duplicate work, and a dashboard can accidentally become an unaudited control surface.

ReleaseGuard makes those concerns first-class constraints. It uses a shared observation window, separate stable/candidate telemetry, persisted evidence, an idempotent state machine, and generation-protected routing confirmation.

## The system in one picture

```text
Candidate image + stable image
              │
              ▼
     Shared canary observation window
              │
              ▼
 OpenTelemetry → ClickHouse telemetry evidence
              │
              ▼
 Deterministic policy engine ───────► immutable verdict
              │                                │
              │                         optional AI explanation
              ▼                                │
 Jenkins + generation token ─────────► confirmed final routing
```

## A concise technical pitch

“ReleaseGuard separates **release authority** from **release explanation**. A Jenkins job deploys a real candidate beside a stable version, then creates an immutable release record. The worker waits for a closed telemetry window, compares stable and candidate metrics, and runs a pure deterministic policy. That policy persists a `PROMOTE`, `HOLD`, `ROLLBACK`, or `INSUFFICIENT_DATA` verdict before any LLM is involved.

If investigation is enabled, a model receives only a read-only MCP tool surface for the current release’s evidence, plus narrowly retrieved reviewed runbook excerpts. Every claim must cite current-run evidence; a runbook is reference material, not instruction. Jenkins—not the model—checks the verdict and a generation token before it changes traffic. That makes the outcome reproducible, inspectable, and safe under telemetry delays, retries, stale jobs, and AI failure.”

## Core capabilities

| Capability               | How ReleaseGuard handles it                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Real canary identity     | Candidate images are tracked by immutable version/image identity rather than a label alone.                         |
| Fair comparison          | Stable and candidate receive traffic in the same observation window.                                                |
| Deterministic safety     | A pure TypeScript policy engine has no network, database, queue, clock, or LLM dependency.                          |
| Durable control plane    | PostgreSQL persists releases, runs, evidence, decisions, and guarded state transitions.                             |
| Asynchronous analysis    | Redis/BullMQ work is at-least-once; database effects are idempotent.                                                |
| Traceable telemetry      | OpenTelemetry traces and sanitized errors flow through an OTEL collector into ClickHouse.                           |
| Safe CI/CD ownership     | Jenkins alone performs the final promotion/rollback action after checking a deployment generation.                  |
| Bounded AI investigation | An MCP-backed investigator can only call read-only, release-scoped evidence tools.                                  |
| Grounded retrieval       | Reviewed/versioned runbooks are retrieved from PostgreSQL full-text search and cited separately from live evidence. |

## Example: a critical regression

Imagine a checkout candidate where stable p95 latency is `21.0 ms`, candidate p95 is `643.0 ms`, and the policy’s absolute p95 ceiling is `500 ms`.

```json
{
  "verdict": "ROLLBACK",
  "riskScore": 100,
  "violations": [
    {
      "code": "CRITICAL_LATENCY_REGRESSION",
      "severity": "CRITICAL",
      "observedValue": 643.016768,
      "threshold": 500,
      "unit": "milliseconds"
    }
  ],
  "finalRouting": {
    "action": "ROLLBACK_CONFIRMED",
    "stablePercentage": 100,
    "candidatePercentage": 0
  }
}
```

The policy makes the safety decision. An investigator may explain the breached limits, cite metric evidence, and point to a reviewed latency runbook. It cannot alter the verdict or call a routing endpoint.

## Safety model

### 1. Deterministic policy precedes AI

The versioned policy engine evaluates, in order:

1. telemetry watermark freshness;
2. minimum candidate sample size;
3. absolute error-rate and latency limits;
4. candidate-versus-stable relative limits with zero-safe arithmetic;
5. non-critical risk components; and
6. a shared-dependency guard when both versions are unhealthy.

| Condition                                                                     | Result               |
| ----------------------------------------------------------------------------- | -------------------- |
| Telemetry is stale or candidate volume is below the minimum                   | `INSUFFICIENT_DATA`  |
| Critical absolute error/p95 limit or critical candidate-only p95 regression   | `ROLLBACK`           |
| Stable and candidate are both unhealthy because of a likely shared dependency | `HOLD`               |
| Risk score reaches a configured rollback or hold threshold                    | `ROLLBACK` or `HOLD` |
| No unsafe condition applies                                                   | `PROMOTE`            |

Missing data is never interpreted as healthy data.

### 2. Release state is explicit and guarded

```text
CREATED → CANARY_DEPLOYING → WARMING_UP → COLLECTING → ANALYSIS_QUEUED
        → ANALYZING → REPORT_READY

REPORT_READY → PROMOTING → PROMOTED
REPORT_READY → AWAITING_APPROVAL → PROMOTING → PROMOTED
REPORT_READY → AWAITING_APPROVAL → ROLLING_BACK → ROLLED_BACK
REPORT_READY → ROLLING_BACK → ROLLED_BACK
```

Only `PROMOTED`, `ROLLED_BACK`, and `FAILED` are terminal. Transition validation and the state update are in the same PostgreSQL transaction. A deployment generation prevents an old CI job or retry from overwriting a newer traffic state.

### 3. AI and RAG are read-only assistance

The investigator is a bounded client of a private MCP server. It can request scoped metrics, sanitized logs, traces, and deployment context. Tool budgets, schemas, release scoping, and citation validation are enforced server-side.

The runbook corpus is deliberately narrow:

- documents are reviewed and versioned;
- PostgreSQL full-text search is used instead of presenting generic web search as authoritative;
- runbook citations are distinct from live evidence citations;
- prompt-injection text inside a runbook is treated as quoted reference material; and
- a retrieved document can never become a deployment instruction.

## Architecture

```text
                         ┌────────────────────┐
                         │       Jenkins      │
                         │ CI/CD + final act  │
                         └─────────┬──────────┘
                                   │ guarded API calls
                                   ▼
┌───────────────┐     ┌──────────────────────────┐      ┌──────────────┐
│ Checkout      │────►│ ReleaseGuard API          │─────►│ PostgreSQL   │
│ stable/canary │     │ release state + evidence  │      │ durable truth│
└──────┬────────┘     └──────────┬───────────────┘      └──────────────┘
       │                          │
       │ OpenTelemetry            │ queued analysis
       ▼                          ▼
┌───────────────┐     ┌──────────────────────────┐      ┌──────────────┐
│ OTEL Collector│────►│ ClickHouse                │◄─────│ Worker       │
│ traces + logs │     │ telemetry query store     │      │ policy + AI  │
└───────────────┘     └──────────────────────────┘      └──────┬───────┘
                                                                  │ read-only
                                                                  ▼
                                                        ┌──────────────────┐
                                                        │ MCP / Runbooks   │
                                                        │ scoped evidence  │
                                                        └──────────────────┘
```

| Area        | Technology                    | Responsibility                                             |
| ----------- | ----------------------------- | ---------------------------------------------------------- |
| API         | NestJS / TypeScript           | release lifecycle, reports, redacted dashboard DTOs        |
| Worker      | NestJS, BullMQ                | queued analysis, deterministic policy, AI orchestration    |
| Persistence | PostgreSQL, Prisma            | releases, decisions, evidence, runbooks, state transitions |
| Queue       | Redis / BullMQ                | at-least-once jobs and retry isolation                     |
| Telemetry   | OTEL Collector, ClickHouse    | ingestion and closed-window metrics queries                |
| Demo        | Node/TypeScript containers    | checkout stable/canary and inventory behavior              |
| Routing     | Local gateway                 | generation-protected traffic updates                       |
| CI/CD       | Jenkinsfile + scenario runner | two-phase release flow and final guarded action            |

## Repository map

```text
apps/
  releaseguard-api/       API and report/dashboard endpoints
  releaseguard-worker/    queued analysis, policy, MCP/AI orchestration
  checkout/               stable/canary checkout demo service
  inventory/              demo dependency
  gateway/                local traffic-routing control boundary
packages/
  domain/                 contracts, policy types, state-machine rules
  persistence/            Prisma schema, repositories, migrations
  telemetry/              OTEL/ClickHouse query layer
  logging/                structured logging helpers
  config/                 validated configuration
  test-fixtures/          deterministic scenario fixtures
docs/                     implementation contracts and walkthroughs
knowledge/runbooks/       reviewed runbook corpus
infrastructure/           OTEL and local infrastructure configuration
scripts/                  verification, scenario, ingestion, evaluation tools
docker-compose.yml        reproducible local stack
Jenkinsfile               guarded CI/CD flow
```

## Run locally

### Prerequisites

- Docker Desktop with roughly **6 GB free memory** for the complete stack.
- Node.js `24.19.0` and pnpm `11.12.0` (pinned in `.nvmrc` / `package.json`).
- Git. Jenkins is optional for the scripted local demonstration.

### 1. Install and verify

```bash
git clone https://github.com/koushik-ch/ReleaseGuard.git
cd ReleaseGuard
cp .env.example .env
corepack enable
pnpm install --frozen-lockfile

pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
```

Before a local demo, place unique values in `.env` for:

```text
RELEASEGUARD_JENKINS_TOKEN=...
GATEWAY_ADMIN_TOKEN=...
ROUTING_INTERNAL_TOKEN=...
```

For a completely offline investigator demonstration:

```text
RELEASEGUARD_AI_PROVIDER=fixture
```

Use `disabled` for deterministic release analysis only. Use `openai` only when a key is supplied via a local environment or secret manager; never commit it.

### 2. Build and start the stack

```bash
pnpm demo:images:build
docker compose up -d

pnpm verify:infra
pnpm verify:migrations
pnpm verify:telemetry
pnpm runbooks:ingest
pnpm runbooks:evaluate
```

| Service          | Local address           |
| ---------------- | ----------------------- |
| ReleaseGuard API | `http://localhost:3000` |
| Gateway          | `http://localhost:8080` |
| ClickHouse HTTP  | `http://localhost:8123` |
| PostgreSQL       | `localhost:5432`        |

These are local-demo endpoints, not a production hosting topology.

### 3. Run a good canary

```bash
BUILD_NUMBER=demo-good \
node scripts/run-release-scenario.mjs --phase prepare --scenario good \
  --artifact artifacts/demo-good.json

node scripts/run-release-scenario.mjs --phase finalize --action PROMOTE \
  --artifact artifacts/demo-good.json
```

### 4. Run a critical regression

```bash
BUILD_NUMBER=demo-bad \
node scripts/run-release-scenario.mjs --phase prepare --scenario bad \
  --artifact artifacts/demo-bad.json

node scripts/run-release-scenario.mjs --phase finalize --action ROLLBACK \
  --artifact artifacts/demo-bad.json
```

Every run writes an immutable JSON artifact with release identity, stable/candidate metrics, the persisted decision, and gateway-confirmed routing. Use a fresh `BUILD_NUMBER` for each repeat.

### 5. Inspect a report

```bash
curl -H "Authorization: Bearer $RELEASEGUARD_JENKINS_TOKEN" \
  http://localhost:3000/v1/releases/<release-id>/report
```

Stop the stack while preserving volumes:

```bash
docker compose down
```

Do not add `-v` unless deleting local PostgreSQL, Redis, and ClickHouse data is intentional.

## Verification surface

| Command                     | What it verifies                                           |
| --------------------------- | ---------------------------------------------------------- |
| `pnpm verify:workspace`     | workspace boundaries and package relationships             |
| `pnpm verify:infra`         | Docker/infrastructure readiness                            |
| `pnpm verify:migrations`    | reproducible Prisma migration behavior                     |
| `pnpm verify:telemetry`     | OTEL-to-ClickHouse persistence and queryability            |
| `pnpm test:services:local`  | stable/canary demo-service behavior                        |
| `pnpm test:telemetry:local` | local telemetry wiring                                     |
| `pnpm runbooks:evaluate`    | bounded retrieval regression checks                        |
| `pnpm test`                 | policy, state, API, worker, MCP, and dashboard-level tests |

The reviewed corpus currently has three retrieval evaluation queries. The check measures whether the expected runbook appears in the top three results and must be rerun whenever corpus or ranking changes. It is not a claim of general search quality.

## Design decisions worth discussing

### Why not let AI decide release safety?

LLMs are useful for summarizing multi-signal evidence, but their output can be unavailable, non-deterministic, poorly grounded, or manipulated by input text. The policy is deterministic and persisted first; if AI fails, the safety verdict still exists.

### Why compare stable and candidate in one window?

It reduces misleading conclusions caused by traffic, load, or dependency conditions that change over time. The shared-dependency guard adds another protection when both versions are unhealthy.

### Why use a generation token for routing?

CI and workers can retry or finish late. Generation makes a traffic mutation an optimistic-concurrency check, so an older job cannot overwrite a newer routing state.

### Why PostgreSQL full-text retrieval rather than a vector database?

For a small reviewed runbook set, full-text search is simpler to audit, version, test, and operate. It avoids implying that arbitrary-document semantic search is safe or necessary for a release-control system.

### Why MCP?

The MCP server gives the model a narrow, observable tool contract. Evidence is scoped to the active release, budgets are enforced, and claims can be checked against returned evidence IDs. The model never receives Jenkins, gateway, database, or deployment credentials.

## Scope and non-goals

ReleaseGuard is a reproducible local demonstration of a release-control design, not a claim of a production orchestrator. The first release intentionally excludes Kubernetes, Kafka, Grafana, Prometheus, Elasticsearch, multi-region rollout, generic web/document search, embeddings, a vector database, and a large operational control console.

The scope is intentional: the project focuses on correctness at the boundary between telemetry, policy, CI/CD, and AI assistance.

## Documentation

The implementation is documented as buildable contracts:

1. [Readiness and scope](docs/00-implementation-readiness.md)
2. [Domain and decision contract](docs/01-domain-and-decision-contract.md)
3. [Telemetry contract](docs/02-telemetry-contract.md)
4. [Demo and CI/CD contract](docs/03-demo-and-ci-contract.md)
5. [Acceptance and test plan](docs/04-acceptance-and-test-plan.md)
6. [Workspace and infrastructure](docs/05-workspace-and-infrastructure-foundation.md)
7. [Release state and API](docs/08-step-4-release-state-and-api.md)
8. [Analysis worker and policy](docs/09-step-5-analysis-worker-and-policy.md)
9. [MCP-backed AI investigator](docs/12-step-8-mcp-ai-investigator.md)
10. [Grounded retrieval and final local demo](docs/13-step-9-grounded-retrieval-dashboard-and-demo.md)
11. [Complete walkthrough and runbook](docs/14-complete-walkthrough-interview-and-hosting-guide.md)

## License

This project currently has no license file. Add an explicit license before accepting external contributions or distributing it as reusable software.
