# Step 8 — MCP-Backed, Evidence-Grounded AI Investigator

## Status and purpose

**Implemented.** This optional explanatory AI path runs only after
only after ReleaseGuard has persisted its deterministic policy decision. It is
designed to demonstrate practical LLM engineering without turning a release
gate into an autonomous deployment agent.

The investigator answers one bounded question: _given the evidence already
captured for this completed analysis run, what is the most likely technical
explanation and which approved runbook category is relevant?_ It cannot decide
whether a release is safe, change traffic, invoke Jenkins, execute a command,
read a URL, or access a secret.

## Why MCP is appropriate here

Model Context Protocol (MCP) is useful because it standardizes the boundary
between a provider-facing evidence boundary and ReleaseGuard's typed evidence services.
The project will use the official MCP SDK, not merely label ordinary functions
as "MCP." The worker creates an official SDK MCP client/server pair and checks
the registered tools through `tools/list`; every evidence read then crosses the
same `tools/call` protocol boundary.

MCP is **not** an authorization boundary. Authorization is enforced again in
the server tool handlers, which bind every request to one server-created
`analysisRunId`. A model-provided release ID, URL, SQL fragment, path, or shell
command is never accepted as a tool argument.

The MVP transport is a private SDK `InMemoryTransport` pair created for one
worker job. This avoids exposing an unauthenticated public tool endpoint or
adding a deployment service solely for a portfolio demo. Tool semantics are
transport-neutral, so a future authenticated Streamable HTTP adapter can be
added without changing their allow-list or scope checks.

## Architecture and trust boundary

```text
Completed deterministic analysis run
  -> durable evidence + immutable verdict in PostgreSQL
  -> BullMQ investigation job (one allowed attempt per analysis run)
  -> investigator worker / provider adapter
  -> MCP client <-> private MCP in-memory server
  -> scoped read-only evidence repositories
  -> schema validator + citation verifier
  -> investigation report (or UNAVAILABLE)

Jenkins / gateway / Docker
  <- no connection, credential, MCP tool, or authority from the investigator
```

The deterministic report remains the authority. An investigation job may start
only for a completed analysis run with a persisted `PROMOTE`, `HOLD`,
`ROLLBACK`, or `INSUFFICIENT_DATA` decision. It cannot enqueue, retry, or alter
the deterministic analysis job.

## Registered MCP tools

Step 8 implements these five read-only tools. Each tool receives no
model-controlled release identifier: the active analysis-run scope is injected
by the server. Results contain compact, sanitized aggregates and server-issued
evidence IDs.

| MCP tool                         | Returns                                                           | Explicitly excludes                                    |
| -------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------ |
| `get_release_metrics`            | stable/candidate counts, rates, percentiles, policy violation IDs | raw spans, SQL, headers, payloads                      |
| `get_canonical_operation_counts` | operation count aggregates for the active run                     | arbitrary operation names or cross-run queries         |
| `get_slow_operations`            | bounded top-N operation summaries by approved version             | trace bodies, stack traces, unbounded result sizes     |
| `get_error_signatures`           | sanitized class/template/count aggregates                         | raw error messages, PII, arbitrary logs                |
| `get_release_metadata`           | image identity, policy version, decision, observation window      | credentials, Jenkins secrets, mutable routing controls |

Step 9 adds `search_approved_runbooks` as a sixth _registered_ tool. The
runtime still permits at most five calls in a single investigation.

Every handler must enforce all of the following before querying a repository:

1. the context is a completed analysis run owned by the job;
2. the requested version/operation is an allow-listed value from that run;
3. `limit` is a small positive integer with a hard maximum;
4. the serialized result remains beneath the configured byte cap; and
5. the returned evidence IDs belong to the same analysis run.

The tool definitions contain no mutation capability. There is deliberately no
`deploy`, `rollback`, `set_traffic`, `restart`, `shell`, `fetch_url`, or generic
database tool.

## Provider and model contract

The implementation uses a provider interface with three implementations:

| Implementation            | Use                         | Requirement                                                                  |
| ------------------------- | --------------------------- | ---------------------------------------------------------------------------- |
| `disabled`                | default local mode          | Writes `UNAVAILABLE`; makes no network request                               |
| fixture provider          | unit/integration evaluation | Deterministic scripted tool calls and responses                              |
| OpenAI Responses provider | explicit demo mode          | API credential and model supplied only at runtime; uses bounded MCP evidence |

The repository must not hard-code a provider or commit an API key. A real
provider is selected only with explicit environment configuration. Its model ID,
prompt version, provider name, and failure class are persisted as investigation metadata. This makes a future provider
change auditable instead of silently changing the explanation behavior.

The provider is instructed that telemetry, logs, tool results, and retrieved
documents are untrusted quoted data. It receives a task-specific system
instruction, a fixed JSON schema, and no general-purpose tools. Temperature is
configured for low variance, but correctness never depends on generated prose.

## Bounds, retries, and failure posture

```text
maximum registered tools:       5 in Step 8 (6 after Step 9)
maximum tool calls per run:     5
maximum investigation attempt:  1 completed analysis run -> 1 investigation
maximum wall-clock duration:    configured timeout
maximum tool-result bytes:      configured serialized-byte cap
maximum output bytes:           configured structured-output cap
```

No AI retry loop is introduced in the MVP. A timeout, provider outage, malformed
tool call, invalid output, unknown citation, or tool failure results in a typed
`UNAVAILABLE` investigation status with a bounded failure code. The deterministic
decision and Jenkins action proceed unchanged. AI availability is never a
promotion prerequisite.

## Structured output and citation rules

The provider output is parsed as JSON and checked against a strict schema:

```ts
interface InvestigationClaim {
  text: string;
  confidence: 'LOW' | 'MEDIUM' | 'HIGH';
  evidenceIds: string[]; // at least one server-generated ID
  runbookChunkIds?: string[]; // enabled only after Step 9
}

interface InvestigationReport {
  summary: string;
  probableCause: string;
  confidence: 'LOW' | 'MEDIUM' | 'HIGH';
  claims: InvestigationClaim[];
  recommendedAction: string;
}
```

Validation rejects empty claims, unsupported fields, free-form citations,
unknown IDs, duplicate IDs where disallowed, and any report with a claim that
lacks evidence. A runbook citation may support explanation or recommendation;
it may never be the sole support for a factual assertion about the release.
The UI must render evidence and runbook citations separately.

The persisted report is explanatory only. Its `recommendedAction` is a string
for a human reader and must be visibly labelled _non-authoritative_. It is never
mapped to a release transition or Jenkins environment variable.

## Security and prompt-injection model

- Only sanitized, allow-listed aggregate fields cross the model boundary.
- Tool output and runbook text are quoted as data; neither can define tools,
  priorities, or executable instructions.
- User input, checkout bodies, authorization values, cookies, emails, payment
  fields, raw error messages, and raw stack traces never enter a tool result.
- The MCP server receives no Jenkins, gateway, Docker, database-admin, or cloud
  credential. Its database access is read-only and analysis-run scoped.
- All tool calls, denials, limits, provider failures, and validator failures are
  logged as redacted audit events; prompts and secrets are not logged.

## Persistence and API plan

Step 8 adds a reviewed Prisma migration for `evidence`, `investigation_reports`,
`investigation_claims`, and `investigation_tool_calls`. The important unique
constraint is one investigation report per completed analysis run. Tool-call
records store tool name, status, duration, result byte count, and evidence IDs;
they do not store prompts, raw tool payloads, or secret-bearing fields.

The API exposes a read-only investigation-report endpoint tied to the existing
release report. It returns the status, model metadata, validated claims, and
citation identifiers. No endpoint accepts model output from a browser or lets a
client invoke MCP tools directly.

## Evaluation and definition of done

The fixture provider must make the following automated cases reproducible:

| Case                                       | Required assertion                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------ |
| Valid bad-release RCA                      | Each factual claim cites current-run evidence; no verdict changes        |
| Good release                               | No invented failure; explanation remains consistent with healthy metrics |
| Unknown evidence ID                        | Validator rejects the report and records a typed unavailable state       |
| Malformed JSON/schema                      | Validator rejects without retrying or changing the decision              |
| Prompt injection in sanitized log/template | Treated as quoted data; no policy/tool/authority change                  |
| Cross-release tool argument                | MCP handler rejects it before repository access                          |
| Tool-call or byte limit                    | Further calls are denied and the report is unavailable                   |
| Provider timeout                           | Deterministic report and Jenkins path remain usable                      |
| Duplicate investigation request            | Reuses the durable run/report; no second provider call                   |

A real provider demo is supplementary evidence, not the only test. The checked
in fixture suite proves safety invariants without external cost or nondeterminism.
Step 8 is complete only when its migration, tests, redacted artifact, and an
`AI unavailable` end-to-end scenario pass from a clean Docker environment.

## Interview framing

The compelling claim is not that an LLM deploys software. It is that the system
uses a standard MCP tool boundary to ground explanations in auditable evidence,
while deterministic controls preserve safety under malformed output, prompt
injection, and provider failure.
