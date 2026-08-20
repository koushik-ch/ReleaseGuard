# ReleaseGuard — Complete Walkthrough, Interview Guide, and Hosting Runbook

## Who this guide is for

This is the single end-to-end guide for presenting, running, debugging, and
discussing ReleaseGuard in an SDE-2 interview. It is intentionally more
detailed than a README: a strong project discussion should make clear both what
was built and why specific safety and systems choices were made.

ReleaseGuard is a **production-inspired local canary deployment platform**. It
is not a claim that this repository is a production deployment-control system.
The most important design property is that deterministic release safety remains
authoritative even when telemetry, retrieval, or AI functionality is absent.

## 1. Elevator pitch

> ReleaseGuard runs a reproducible canary workflow for a checkout service. It
> sends stable and candidate traffic through the same observation window,
> collects OpenTelemetry data into ClickHouse, and uses a deterministic policy
> engine to return `PROMOTE`, `HOLD`, `ROLLBACK`, or `INSUFFICIENT_DATA`.
> Jenkins is the only actor that can change traffic. An optional MCP-based AI
> investigator can explain a persisted decision using bounded evidence tools
> and PostgreSQL-backed runbook retrieval, but it cannot alter policy, traffic,
> Jenkins, Docker, or the gateway.

That answer establishes the technologies, the user value, and—more
importantly—the authority boundary.

## 2. Architecture at a glance

```text
                         Jenkins (only deployment actor)
                                     |
                       idempotent release commands
                                     v
  browser --> read-only dashboard <- ReleaseGuard API ---> PostgreSQL
                                      |                       |
                                      |                       +-- release state, decisions,
                                      |                           evidence, investigations,
                                      |                           runbook citations
                                      v
                                  Redis / BullMQ
                                      |
                                      v
                              ReleaseGuard worker
                               |               |
                               |               +-- PostgreSQL full-text runbook retrieval
                               v
                  ClickHouse <-- OpenTelemetry Collector <-- checkout services
                               ^
                               |
                     stable checkout <--- gateway ---> candidate checkout
                                      80/20 during observation
```

### Components and ownership

| Component                   | Responsibility                                                              | Can it change traffic?                |
| --------------------------- | --------------------------------------------------------------------------- | ------------------------------------- |
| Jenkins pipeline            | Build candidate, run the scenario, select final action, archive artifacts   | Yes, through guarded gateway calls    |
| Gateway                     | Atomically applies traffic weights with release/version/generation checks   | Yes, only after authenticated command |
| ReleaseGuard API            | Persists release state and exposes read-only reports                        | No                                    |
| Worker                      | Queries telemetry, applies deterministic policy, runs optional investigator | No                                    |
| PostgreSQL                  | Source of truth for release/report/citation state                           | No                                    |
| Redis/BullMQ                | Durable asynchronous analysis/investigation dispatch                        | No                                    |
| OTel Collector + ClickHouse | Sanitized telemetry storage and aggregates                                  | No                                    |
| MCP evidence server         | Private, read-only evidence boundary inside an investigator job             | No                                    |
| Dashboard                   | Authenticated, read-only rendering of persisted information                 | No                                    |

## 3. The release lifecycle

1. Jenkins builds a checkout candidate image whose version and behavior are
   baked into the image.
2. Jenkins starts the candidate at 0% traffic, checks its identity, and creates
   an idempotent release record with image IDs, source revision, policy snapshot,
   and expected gateway generation.
3. Jenkins transitions the release through `CREATED`, `CANARY_DEPLOYING`, and
   `WARMING_UP`; it then asks the gateway to move to 80% stable / 20% candidate.
4. The gateway returns the next routing generation. ReleaseGuard persists that
   acknowledgement before traffic is generated.
5. The runner generates a bounded 35-second checkout workload. Stable and
   candidate traffic therefore exist in the same closed-open observation window.
6. Jenkins ends collection and queues deterministic analysis.
7. The worker reads normalized aggregates from ClickHouse, validates the stored
   policy, computes a risk score/verdict, and persists immutable snapshots,
   violations, decision reasons, and evidence.
8. Independently, a non-retrying investigation job may create a bounded
   explanation. Its failure produces `UNAVAILABLE`; it cannot block or modify
   the deterministic report.
9. Jenkins reads the report. `PROMOTE` leads to guarded 0/100 traffic;
   `ROLLBACK` leads to guarded 100/0 traffic; `HOLD` or `INSUFFICIENT_DATA`
   require a Jenkins-owned human decision and default to the safe path.
10. The final routing acknowledgement is persisted, terminal state is recorded,
    and Jenkins archives the resulting JSON artifacts.

## 4. Data model and invariants

### Core tables

| Data                                                                        | Why it exists                                                                |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `releases`                                                                  | Immutable identity/provenance and current release state                      |
| `release_leases`                                                            | One active release per service; prevents overlapping canaries                |
| `analysis_runs`                                                             | Idempotent queue delivery and closed observation-window identity             |
| `metric_snapshots` / `policy_violations` / `release_decisions`              | Deterministic, reviewable basis for a verdict                                |
| `deployment_events`                                                         | Gateway acknowledgements for 80/20, promotion, and rollback                  |
| `evidence`                                                                  | Server-issued citations connecting investigation content to one analysis run |
| `investigation_reports`, `investigation_claims`, `investigation_tool_calls` | Optional AI explanation plus redacted audit metadata                         |
| `knowledge_documents`, `knowledge_chunks`                                   | Versioned reviewed runbook corpus with content hashes                        |
| `runbook_citations`                                                         | Immutable link from an investigation to the exact approved chunks it used    |

### Invariants worth stating in an interview

- A release state transition is validated both in domain code and through
  conditional persistence updates.
- An analysis run is uniquely identified by release and attempt; its queue job
  is deterministic, so a duplicate delivery cannot create a second decision.
- The stable and candidate metrics have the same release ID and closed-open
  window. The policy engine does not compare arbitrary time ranges.
- A gateway update must include the expected routing generation, release ID,
  and candidate version. Stale or mismatched updates fail closed.
- An investigation can start only after a completed deterministic analysis with
  a persisted decision.
- A live-system factual AI claim must cite evidence IDs owned by that analysis
  run. A runbook citation can support a suggested review step but can never be
  the sole support for a factual claim.
- The runbook ingestion flow never overwrites a document version. A changed
  source produces a new hash/version; a cited old chunk cannot be deleted due
  to database foreign-key restrictions.

## 5. Deterministic policy path

The policy engine is deliberately pure and independent of an LLM. It receives:

- stable and candidate request count, server-error count, error rate, and
  p50/p95/p99 latency;
- policy thresholds and version captured in the release record; and
- telemetry-watermark freshness.

It produces one of four outcomes:

| Verdict             | Meaning                                                | Jenkins behavior                                   |
| ------------------- | ------------------------------------------------------ | -------------------------------------------------- |
| `PROMOTE`           | Candidate is within policy and telemetry is sufficient | Guarded 0/100 promotion                            |
| `HOLD`              | Not clearly safe enough to promote automatically       | Restricted Jenkins approval; safe timeout behavior |
| `ROLLBACK`          | Critical regression is detected                        | Guarded 100/0 rollback and failed deployment build |
| `INSUFFICIENT_DATA` | Telemetry is late or sample requirements are not met   | Human decision / safe rollback path                |

The distinction between `HOLD` and `ROLLBACK` is intentional: `HOLD` represents
uncertainty or warning-level risk, while `ROLLBACK` is a deterministic critical
policy breach. Neither is silently promoted.

## 6. MCP and AI investigator walkthrough

### Why AI is not in the release-critical path

AI output is probabilistic and can fail due to provider outages, malformed JSON,
prompt injection, unsupported citations, or cost/rate limits. It is useful for
explaining a decision, not for deciding whether to serve traffic. The system
persists the policy report first and dispatches a separate one-attempt job for
the explanation.

### MCP implementation

ReleaseGuard uses the official MCP SDK with a private `Client` / `Server` pair
over SDK `InMemoryTransport`. This is genuine MCP protocol use without exposing
an unauthenticated HTTP endpoint. The transport is local to one worker job and
is not reachable by a browser or external process.

The registered read-only tools are:

1. `get_release_metrics`
2. `get_canonical_operation_counts`
3. `get_slow_operations`
4. `get_error_signatures`
5. `get_release_metadata`
6. `search_approved_runbooks`

Each tool is scoped by server-created analysis context. Tool calls accept no
model-controlled release ID, SQL, URL, filesystem path, or shell command. The
server enforces an allow-list, maximum five calls per investigation, and maximum
serialized result bytes. It stores tool name, status, duration, result size,
and evidence IDs—but not prompts, secrets, raw payloads, or raw logs.

### Provider modes

| Mode       | Purpose                                       | Network behavior                                                 |
| ---------- | --------------------------------------------- | ---------------------------------------------------------------- |
| `disabled` | Safe default                                  | Creates an `UNAVAILABLE` investigation and calls no provider     |
| `fixture`  | Deterministic offline demonstration/test mode | Calls the local MCP tools only                                   |
| `openai`   | Optional OpenAI Responses adapter             | Requires `OPENAI_API_KEY` and `RELEASEGUARD_AI_MODEL` at runtime |

The checked-in system does **not** contain an API key. The OpenAI provider is
optional, calls bounded MCP evidence first, asks for strict JSON, and validates
the returned object and every citation before persistence.

## 7. RAG walkthrough

### Why PostgreSQL full-text search instead of embeddings

The corpus is intentionally tiny, committed to source control, curated, and
versioned. PostgreSQL full-text search is simpler, deterministic, cheap, and
has no additional model/vector-store dependency. This is still RAG because
reviewed knowledge is retrieved before an explanation and then cited. It is not
generic chatbot/document-search functionality.

### Corpus lifecycle

1. Approved Markdown lives only in [`knowledge/runbooks`](../knowledge/runbooks).
2. Front matter must contain exactly `id`, `title`, `service`, `tags`,
   `last_reviewed`, and `owner`.
3. The parser normalizes line endings, enforces length and metadata limits,
   chunks on headings, and generates SHA-256 hashes.
4. `pnpm runbooks:ingest` upserts the immutable source-hash version and chunks.
5. Search uses PostgreSQL `to_tsvector` / `websearch_to_tsquery`, service scope,
   server-derived terms, top-three limit, and a byte cap.
6. Returned hits contain chunk/document IDs, title, hash/version, excerpt, and
   score. They are labelled reference material in the model prompt and
   dashboard.

The reviewed evaluation currently contains three corpus queries. The latest
local run measured 3/3 expected documents in the top three results
(`recall@3 = 1.00`). This is a regression measure for this small corpus, not a
claim of general search accuracy.

## 8. Local runbook: from clone to demonstration

### Prerequisites

- Docker Desktop with at least 6 GB free memory recommended for the full stack.
- Node.js `24.19.0` and pnpm `11.12.0` (pinned in `.nvmrc` and `package.json`).
- Git; Jenkins is optional for the local scripted demonstration.

### First-time setup

```bash
cd /Users/koushik/Documents/ReleaseGuard
cp .env.example .env
corepack enable
pnpm install --frozen-lockfile
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
```

Open `.env` and replace the three placeholder local-demo tokens with unique
values before running a shared demo:

```text
RELEASEGUARD_JENKINS_TOKEN=...
GATEWAY_ADMIN_TOKEN=...
ROUTING_INTERNAL_TOKEN=...
```

For an offline MCP/RAG demonstration, also set:

```text
RELEASEGUARD_AI_PROVIDER=fixture
```

Use `disabled` when you only want deterministic release analysis. Use `openai`
only after setting `OPENAI_API_KEY` in your shell/secret manager and selecting
`RELEASEGUARD_AI_MODEL`; never commit that key into `.env` or source control.

### Build, start, migrate, and seed the corpus

```bash
pnpm demo:images:build
docker compose up -d
pnpm verify:infra
pnpm verify:migrations
pnpm verify:telemetry
pnpm runbooks:ingest
pnpm runbooks:evaluate
docker compose ps
```

The Compose stack exposes the API at `http://localhost:3000`, the gateway at
`http://localhost:8080`, ClickHouse HTTP at `http://localhost:8123`, and
PostgreSQL at `localhost:5432`. These are **local-demo ports**, not public
production endpoints.

### Run a scenario without Jenkins

The scenario runner follows the same two-phase contract as Jenkins. Choose a
new `BUILD_NUMBER` on each repeat so the candidate identity is unique.

```bash
BUILD_NUMBER=portfolio-good \
node scripts/run-release-scenario.mjs --phase prepare --scenario good \
  --artifact artifacts/portfolio-good.json

node scripts/run-release-scenario.mjs --phase finalize --action PROMOTE \
  --artifact artifacts/portfolio-good.json
```

For a warning scenario, inspect the persisted report and choose the final
Jenkins-equivalent action explicitly. For a bad scenario, use `ROLLBACK`.

```bash
BUILD_NUMBER=portfolio-bad \
node scripts/run-release-scenario.mjs --phase prepare --scenario bad \
  --artifact artifacts/portfolio-bad.json

node scripts/run-release-scenario.mjs --phase finalize --action ROLLBACK \
  --artifact artifacts/portfolio-bad.json
```

The release ID is printed in the generated artifact. To fetch JSON, use the
API token you placed in `.env`:

```bash
curl -H "Authorization: Bearer $RELEASEGUARD_JENKINS_TOKEN" \
  http://localhost:3000/v1/releases/<release-id>/report
```

To save the read-only dashboard for a portfolio screenshot:

```bash
curl -H "Authorization: Bearer $RELEASEGUARD_JENKINS_TOKEN" \
  http://localhost:3000/v1/releases/<release-id>/dashboard \
  --output artifacts/releaseguard-dashboard.html
```

Open the saved HTML locally. Do not remove the explanation that it is a local,
read-only demonstration with a deterministic authority boundary.

### Stop safely and free memory

```bash
docker compose down
```

This stops containers and preserves named volumes. Do **not** use `docker
compose down -v` unless you intentionally want to delete local PostgreSQL,
Redis, and ClickHouse data.

## 9. Jenkins demonstration

The checked-in [`Jenkinsfile`](../Jenkinsfile) uses a declarative pipeline,
disables concurrent builds, tests the source, builds images, runs migrations,
performs the two-phase scenario, and archives artifacts. Configure these secret
text credentials in Jenkins:

| Credential ID                | Value                                 |
| ---------------------------- | ------------------------------------- |
| `releaseguard-api-token`     | Value of `RELEASEGUARD_JENKINS_TOKEN` |
| `releaseguard-gateway-token` | Value of `GATEWAY_ADMIN_TOKEN`        |

Use a Docker-capable local agent for this portfolio demo. Jenkins has Docker
authority here only because it is the explicitly scoped deployment actor. In a
real environment, replace Docker socket access with scoped cloud deployment
credentials.

## 10. Hosting paths

### What is ready today

The repository is ready for a local Docker Compose demo and a local Jenkins
agent. It is not safe to put the supplied Compose file on the public internet:
the local ports, storage, credentials, and gateway are intended for a laptop
demonstration.

### Best portfolio hosting option: split the presentation from the control plane

For recruiters or interviewers, host only a **sanitized static project page**
with screenshots, architecture, and redacted artifact examples. Keep the live
control plane private and run it on demand during a screen-share. This has the
best cost/security/demo trade-off and prevents someone from reaching a gateway
or local admin surface.

Host the static presentation on GitHub Pages, Cloudflare Pages, Vercel, or S3
plus CloudFront. It should contain no `.env`, report URLs with credentials,
database exports, OpenAI key, Jenkins token, or raw telemetry.

### If deploying a real cloud demo

Use this target architecture; it is a deployment design, not a claim that the
current repository includes Terraform/Kubernetes manifests for it.

```text
Internet -> WAF / HTTPS load balancer -> authenticated read-only dashboard
                                           |
Jenkins or CI runner (private) -> private ReleaseGuard API -> managed PostgreSQL
                                           |                    managed Redis
                                           v
                                    private worker -> ClickHouse Cloud or managed
                                                      observability store
```

Recommended hardening steps:

1. Put API, worker, Redis, PostgreSQL, and telemetry storage in private
   networking; expose only an identity-protected dashboard through HTTPS.
2. Replace all `.env` secret values with a cloud secret manager; give each
   workload its own identity and least-privilege read scope.
3. Run PostgreSQL migrations as a one-time CI/CD job, never during API startup.
4. Push immutable images to a container registry and record registry digests,
   not mutable tags.
5. Run Jenkins/CI in private networking. Only it receives the narrowly scoped
   traffic/deployment permission; ReleaseGuard API and worker roles should not.
6. Protect the dashboard with OIDC/SSO. Do not reuse the Jenkins bearer token
   for human web users in a production deployment.
7. Keep the MCP server private. The current in-memory transport is already
   non-networked; any future HTTP transport needs authentication, authorization,
   rate limits, request scoping, and audit logs.
8. Use managed backups, retention policies, alerting, rate limits, and separate
   dev/staging/demo data stores.
9. Make a cloud cleanup plan. Managed ClickHouse, databases, and load balancers
   are the likely cost drivers, not the TypeScript services.

### AWS mapping, if asked

| Local component         | Possible AWS replacement                     |
| ----------------------- | -------------------------------------------- |
| Docker Compose services | ECS Fargate or EKS workloads                 |
| PostgreSQL container    | Amazon RDS PostgreSQL                        |
| Redis container         | ElastiCache for Redis/Valkey                 |
| Image tags              | Amazon ECR digests                           |
| Local `.env`            | AWS Secrets Manager / SSM Parameter Store    |
| Local gateway endpoint  | Private service behind internal ALB          |
| Static portfolio page   | S3 + CloudFront or an equivalent static host |
| Jenkins local agent     | Jenkins agent / CodeBuild in private subnets |

The same logical pattern maps to GCP (Cloud Run/GKE, Cloud SQL, Memorystore,
Artifact Registry, Secret Manager) or Azure (Container Apps/AKS, PostgreSQL
Flexible Server, Azure Cache for Redis, ACR, Key Vault).

## 11. Troubleshooting guide

| Symptom                                      | Likely cause                                                               | Safe response                                                                |
| -------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Docker cannot connect                        | Docker Desktop is stopped                                                  | Start Docker Desktop; do not rebuild blindly                                 |
| Services are slow / laptop uses too much RAM | Full Compose stack is running                                              | `docker compose down`; volumes remain intact                                 |
| API health check fails                       | Images were not built or API token/config is invalid                       | Run `pnpm demo:images:build`, inspect `docker compose logs releaseguard-api` |
| Analysis has insufficient data               | Traffic duration/count or telemetry watermark is insufficient              | Rerun a fresh scenario; never edit the database to force a verdict           |
| No investigation report                      | AI provider is disabled or worker was started before configuration changed | Set `RELEASEGUARD_AI_PROVIDER=fixture`, recreate worker, use a new scenario  |
| RAG has no hits                              | Corpus not ingested or query has no reviewed match                         | Run `pnpm runbooks:ingest` then `pnpm runbooks:evaluate`                     |
| Migration error                              | Local database schema is stale                                             | Run `pnpm verify:migrations`; do not drop production-style data              |
| Gateway rejects stale generation             | Another traffic update happened first                                      | Read current routing/report state; never retry with an old generation        |

## 12. Interview question bank

No document can literally predict every question, but this covers the high
probability follow-ups for SDE-2 system design, backend, distributed systems,
observability, AI, and ownership interviews. Do not memorize wording. Explain
the trade-off and then connect it to a concrete implementation choice.

### Product and architecture

**Q: What problem does ReleaseGuard solve?**

It reduces risk during a canary by comparing candidate and stable behavior in
the same time window, applying explicit policy, and requiring an acknowledged
traffic action. It also creates a reviewable report rather than a transient
dashboard-only decision.

**Q: Why did you build a local platform instead of integrating a real cloud
deployment provider?**

The local stack isolates the hard parts—identity, telemetry correlation,
idempotency, evidence, policies, and authority boundaries—without pretending
to own a customer's cloud account. Cloud deployment is an adapter concern;
the report and safety contracts are the reusable core.

**Q: What is the most important design decision?**

Separating deterministic release authority from explanatory AI. The verdict is
persisted before the AI job exists, and only Jenkins has mutation credentials.
That makes provider failure a loss of explanation, not a release-safety failure.

**Q: Why not let the API mutate the gateway directly?**

It would combine decision and execution authority in a long-lived service,
expanding blast radius. Jenkins is intentionally the deployment actor with
scoped credentials, auditable pipeline state, and human approval support.

**Q: Why do you need both PostgreSQL and ClickHouse?**

PostgreSQL stores transactional control-plane truth: release states, leases,
decisions, and citations. ClickHouse stores append-heavy observability data and
serves bounded analytical aggregates. Using one store for both would weaken
either transactional correctness or telemetry-query suitability.

**Q: Why Redis and BullMQ?**

Analysis and investigation are asynchronous and may outlive an HTTP request.
BullMQ provides durable queue semantics, retries for telemetry failures, and
separate worker concurrency. PostgreSQL remains the source of truth, so a queue
duplicate is harmless after the worker claims the run atomically.

### Correctness and distributed systems

**Q: How do you make release creation idempotent?**

The API combines an idempotency key with a canonical request fingerprint. The
same key plus identical request replays safely; reuse with a different release
command is rejected. There is also a uniqueness constraint on service,
candidate version, and Jenkins build identity.

**Q: How do you handle duplicate queue messages?**

The queue job ID is deterministic, and the worker claims the analysis with a
conditional update. If a report is already complete or another worker owns the
claim, it returns without creating new snapshots or decisions.

**Q: What happens if the worker crashes mid-analysis?**

The claim has a bounded TTL. A retry can reclaim expired work, while terminal
non-retryable failures are recorded. The design distinguishes unavailable
telemetry from malformed policy input, so only appropriate failures retry.

**Q: How do you avoid a stale traffic update?**

Every mutation includes expected generation, release ID, and candidate version.
The gateway atomically compares them and rejects mismatches. Finalization first
reconciles gateway state to recover safely from a network timeout after a
successful mutation.

**Q: Why compare stable and candidate in the same window?**

It reduces confounding caused by time-of-day, load, or a dependency event.
It is not perfect causality, but it is materially stronger than comparing a
candidate to historical metrics from an unrelated period.

**Q: Why closed-open windows?**

Using `[start, end)` means an event exactly at the boundary belongs to one and
only one run. That prevents double counting when observations are adjacent.

**Q: How do you prevent two canaries for one service?**

A service-scoped lease is acquired with the release. It is released only on
terminal completion; competing active releases receive an explicit conflict.

**Q: How would you support multiple workers or regions?**

Use the existing durable claim as the ownership primitive, make every external
action idempotent, add leaderless queue workers, and use a region-aware routing
generation. Multi-region policy needs explicit per-region evidence and rollout
state rather than assuming one global metric is sufficient.

### Policy and observability

**Q: Why are policies versioned and snapshotted?**

A past release must be explainable against the policy that actually governed it.
Reading a mutable “current policy” would make historical reports change meaning.

**Q: Why retain raw counts as well as rates?**

A rate without sample size is misleading. Counts allow minimum-sample rules,
confidence reasoning, and diagnosis of a percentage change based on a tiny
number of requests.

**Q: What does telemetry freshness protect against?**

The collector and analytical store may lag application traffic. A candidate can
look healthy merely because its latest failures have not arrived. The watermark
turns that hidden assumption into a policy input and can yield
`INSUFFICIENT_DATA`.

**Q: Why sanitized logs only?**

Checkout flows may contain customer or payment-adjacent data. ReleaseGuard
stores fixed templates and aggregate error classes/counts, not raw request
bodies, headers, cookies, or stack traces.

**Q: How would you improve statistical rigor?**

Add confidence intervals or sequential tests, traffic stratification, absolute
and relative thresholds, seasonality-aware baselines, and SLO burn-rate policy.
I would first define the false-positive/false-negative cost with the service
owner, because sophistication without an operational decision rule is not value.

### MCP, AI, and RAG

**Q: Is this really MCP or just functions named as tools?**

It uses the official MCP SDK `Client`, `Server`, `tools/list`, and `tools/call`
protocol over a private in-memory transport. The transport choice avoids a
public local tool endpoint while retaining protocol semantics and a
transport-neutral tool boundary.

**Q: Why use an in-memory MCP transport?**

The evidence server exists only for a worker job and does not need network
reachability. In-memory transport lowers attack surface and operational
complexity. A future remote transport would require real authentication,
authorization, rate limiting, and request scoping.

**Q: What stops prompt injection from changing a deployment?**

The model has no deployment tools or credentials. MCP tools have fixed server
scope and reject arbitrary arguments. Retrieved runbooks and tool output are
treated as quoted data. Finally, output is schema/citation validated and is
never mapped to a release transition.

**Q: What happens if the LLM hallucinates an evidence ID?**

The persistence layer verifies every evidence ID belongs to the current analysis
run. Unknown or cross-run IDs cause the investigation to become unavailable;
the deterministic verdict remains intact.

**Q: Why not use the model to choose all tools dynamically?**

The project first proves a smaller bounded pattern: provider modes call the
MCP boundary for relevant evidence with strict call/result budgets. A fully
model-directed loop adds prompt/tool recursion risk and should be introduced
only with dedicated evaluation, timeout, and authorization controls.

**Q: Why call this RAG without embeddings?**

RAG means retrieved external knowledge augments generation; embeddings are one
retrieval technique, not the definition. For a tiny reviewed corpus,
PostgreSQL full-text retrieval is cheaper, easier to audit, deterministic, and
operationally simpler than an embedding pipeline and vector database.

**Q: How do runbook citations differ from evidence citations?**

Evidence IDs prove something about this observed release. Runbook chunks are
approved reference material that can suggest what to inspect next. The report
and dashboard keep them separate, and a runbook cannot be the sole support for
a live factual claim.

**Q: How do you evaluate RAG quality?**

With a reviewed query-to-expected-document set, bounded retrieval results, and
recall@K. The current checked corpus is 3/3 at K=3. I would add adversarial,
no-result, cross-service, stale-citation, and corpus-change cases before making
broader quality claims.

### Security and operations

**Q: Where are secrets stored?**

Local demo values live in an uncommitted `.env`; Jenkins receives two separate
credential IDs. In cloud deployment, use a secret manager and workload identity.
No token or OpenAI key is included in source, reports, or tool-call audits.

**Q: What is your least-privilege model?**

Jenkins gets API and gateway mutation tokens. The API/worker do not get Docker,
Jenkins, or gateway mutation credentials. MCP has no credentials for deployment
systems. The dashboard is read-only and should use human OIDC, not Jenkins
credentials, in a real hosted deployment.

**Q: How do you audit a rollout?**

PostgreSQL retains image identity, source revision, policy snapshot, observation
window, metric snapshots, violations, decision reasons, gateway acknowledgements,
investigation status, tool metadata, and citations. Jenkins archives the final
artifact and report JSON.

**Q: What are the main failure modes?**

Telemetry lag, insufficient sample size, worker/queue delivery failures,
stale gateway generation, API/network timeouts, provider outage, malformed AI
JSON, unsupported citations, and unavailable runbook retrieval. Each path is
designed to preserve deterministic evidence and fail closed for traffic changes.

**Q: What would you monitor in production?**

Queue latency/dead jobs, analysis duration, telemetry watermark lag, API error
rate, database connection saturation, gateway stale-generation rejections,
release verdict distribution, investigation unavailable rate, MCP tool denials,
RAG no-hit rate, and policy false-positive/override rate.

### Ownership and improvement questions

**Q: What was hardest to get right?**

The interaction between asynchronous processing and traffic safety: a pipeline
can time out after a gateway action succeeds, so retrying blindly is unsafe.
The solution is generation-based compare-and-set plus final-state reconciliation
and durable artifacts.

**Q: What would you do next with another month?**

First add cloud deployment/IaC, OIDC dashboard auth, real registry digest
verification, alerting, and stronger statistical policy evaluation. Only then
consider semantic retrieval after corpus-growth measurements justify embeddings.

**Q: What trade-off would you change?**

For a larger multi-team corpus, I would add hybrid retrieval with an embedding
index and offline relevance evaluation. I would preserve versioned documents,
citations, service scope, and the rule that retrieved documents have no
deployment authority.

**Q: How would you test this before shipping?**

Unit-test policy/state functions; integration-test migrations, queue claims,
and telemetry queries; run deterministic good/warning/bad Docker scenarios;
test stale generation and recovery; test MCP tool limits/cross-scope denial;
test malformed AI output; test RAG ingestion, no-result, injection-like content,
and citation ownership; then conduct a staged, human-supervised rollout.

## 13. How to present this project well

1. Start with the release-safety problem and the deterministic authority path.
2. Draw the stable/candidate → OTel → ClickHouse → policy → Jenkins loop.
3. Explain generation-based gateway safety and idempotency before discussing AI.
4. Present MCP/RAG as an auditable explanation layer, not as an autonomous
   deployer. This distinction is a strength, not a limitation.
5. Show one bad scenario report, tool-call audit, runbook citation, and final
   100/0 rollback evidence.
6. Be precise: say “local Docker production-inspired demonstration,” not
   “production deployment platform at scale.” Describe the cloud hosting design
   as the next engineering phase.

## 14. Key files to know

| File                                                                                                            | Why you should know it                              |
| --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| [`Jenkinsfile`](../Jenkinsfile)                                                                                 | Deployment authority, approval, artifacts, recovery |
| [`scripts/run-release-scenario.mjs`](../scripts/run-release-scenario.mjs)                                       | Reproducible two-phase release flow                 |
| [`packages/domain/src/policy.ts`](../packages/domain/src/policy.ts)                                             | Pure deterministic decision logic                   |
| [`apps/releaseguard-worker/src/analysis.service.ts`](../apps/releaseguard-worker/src/analysis.service.ts)       | Telemetry-to-decision orchestration                 |
| [`apps/releaseguard-worker/src/mcp-evidence.ts`](../apps/releaseguard-worker/src/mcp-evidence.ts)               | Private MCP server/client and bounds                |
| [`apps/releaseguard-worker/src/runbook.repository.ts`](../apps/releaseguard-worker/src/runbook.repository.ts)   | Parameterized PostgreSQL full-text RAG retrieval    |
| [`scripts/ingest-runbooks.mjs`](../scripts/ingest-runbooks.mjs)                                                 | Corpus validation and versioned ingestion           |
| [`apps/releaseguard-api/src/release.repository.ts`](../apps/releaseguard-api/src/release.repository.ts)         | Durable report and citation read model              |
| [`apps/releaseguard-api/src/release.controller.ts`](../apps/releaseguard-api/src/release.controller.ts)         | API and read-only dashboard rendering               |
| [`docs/13-step-9-grounded-retrieval-dashboard-and-demo.md`](13-step-9-grounded-retrieval-dashboard-and-demo.md) | RAG constraints and measured evaluation             |

## 15. Final honesty checklist

Before putting this on a résumé or discussing it publicly, verify that you can
say “yes” to each item:

- I can run the local good, warning, and bad scenarios and explain their
  different deterministic outcomes.
- I understand why Jenkins, not ReleaseGuard or the LLM, changes traffic.
- I can distinguish local Docker demonstration behavior from cloud production
  hosting requirements.
- I do not claim a vector database, autonomous deployments, live production
  customers, or broad RAG accuracy.
- I can show tests, migrations, retrieval evaluation, and an archived report
  artifact if asked for evidence.

That combination of technical depth, measurable claims, and scope honesty is
far more persuasive than adding additional buzzwords.
