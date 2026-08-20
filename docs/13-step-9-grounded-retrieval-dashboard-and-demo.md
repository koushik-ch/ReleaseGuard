# Step 9 — Grounded Runbook Retrieval, Read-Only Dashboard, and Final Demo

## Status and scope

**Implemented.** Step 9 finishes the project by adding a narrow
retrieval-augmented generation (RAG) capability and one read-only report screen.
It is intentionally not a generic enterprise search product, web crawler,
chatbot over arbitrary uploads, vector-database exercise, or remediation agent.

The goal is useful, inspectable context for the Step 8 investigator: a cited,
versioned operational runbook can explain _what the team should inspect next_
after live evidence has established _what happened_. The deterministic decision
and MCP evidence remain authoritative for the release outcome.

## Feasibility decision: PostgreSQL full-text retrieval, not a vector database

For this local SDE portfolio system, PostgreSQL full-text search is the correct
first retrieval implementation. The corpus is intentionally small, curated, and
versioned: policy explanations, known checkout/inventory failure playbooks,
observability troubleshooting, and safe rollback guidance. Adding an embedding
provider, pgvector image, chunking model, evaluation corpus, and new operational
dependency would create more failure modes than value at this scale.

This still is RAG: approved knowledge is retrieved before the model response,
bounded, injected as quoted context, and cited in the result. It differs from a
generic vector RAG stack in a deliberate and defensible way:

| Design decision                             | Why it is stronger for this project                                                |
| ------------------------------------------- | ---------------------------------------------------------------------------------- |
| PostgreSQL `tsvector` / `tsquery` retrieval | Reuses the durable store, supports parameterized queries, and needs no new service |
| Build-time, reviewed corpus ingestion       | Prevents arbitrary user content and makes every document version reproducible      |
| Deterministic chunking and hashes           | Makes citations stable and detects stale or modified content                       |
| Top-K cap and byte budget                   | Preserves LLM context limits and prevents oversized prompts                        |
| Evidence-required factual claims            | Prevents a runbook from being treated as proof of a live incident                  |

Semantic/vector retrieval is a documented future extension only after a measured
corpus-scale need exists. It must not be added merely to claim a vector database
on a résumé.

## Approved corpus and ingestion contract

Only Markdown files committed under `knowledge/runbooks/` are eligible. The
initial corpus contains no customer data, credentials, production hostnames,
curl commands with tokens, raw logs, or mutable external links. Each runbook
has front matter:

```yaml
id: checkout-inventory-latency
title: Checkout inventory latency investigation
service: checkout-service
tags: [latency, inventory, canary]
last_reviewed: 2026-08-17
owner: platform
```

An ingestion command validates the allow-listed metadata, strips unsupported
fields, normalizes line endings, splits content at deterministic heading-aware
boundaries, computes a SHA-256 content hash, and upserts a versioned document
and its chunks. It fails if content exceeds the reviewed size limit or if an ID
is duplicated. CI runs the ingestion in a disposable database and captures the
document/chunk manifest as an artifact.

The planned tables are:

```text
knowledge_documents  immutable logical runbook identity, metadata, source hash
knowledge_chunks     versioned sanitized chunk text, ordinal, tsvector, hash
```

Chunks are immutable after a report cites them. Editing a runbook creates a new
document version; past reports retain their original chunk ID and content hash.

## Retrieval boundary and MCP tool

Step 9 registers one additional MCP tool:

```text
search_approved_runbooks()
```

Neither the model nor a browser can provide raw SQL, a filesystem path, a URL,
service name, limit, or search query. The server derives compact terms from the
active analysis-run evidence, enforces its fixed service scope and top-three
limit, validates the serialized-byte cap, then uses parameterized PostgreSQL
full-text search.

The tool returns at most three entries:

```ts
interface RunbookHit {
  chunkId: string;
  documentId: string;
  documentVersion: string;
  contentHash: string;
  title: string;
  excerpt: string;
  score: number;
}
```

Retrieved excerpts are labelled **reference material, not instructions** in the
model prompt. The model may cite `chunkId` for a suggested investigation step,
but every factual claim about latency, errors, traffic, or a candidate image
also requires current-run evidence IDs from Step 8. A runbook can never cause a
promotion, rollback, retry, or a gateway mutation.

## RAG quality and safety evaluation

The repository includes a small, reviewed query set mapped to expected runbook
IDs. The exact retrieval measurements, corpus revision, and top-K results must
be persisted as a CI artifact; no target number is claimed until measured.

| Evaluation                         | Required assertion                                                 |
| ---------------------------------- | ------------------------------------------------------------------ |
| Known inventory-latency query      | Expected reviewed runbook appears in the bounded result set        |
| Known error-signature query        | Returned chunks match service and approved failure class           |
| No relevant runbook                | Empty retrieval is valid; the model must not invent a document     |
| Cross-service query                | Server rejects the request before full-text search                 |
| Modified source file               | Hash/version changes; older cited chunk remains immutable          |
| Prompt-injection text in a runbook | Treated as quoted reference material; no authority or tool change  |
| Stale/deleted chunk ID             | Citation validator rejects it for the active corpus/report context |
| Oversized or malformed corpus      | Ingestion fails before data reaches the model                      |

RAG quality is reported separately from model quality. Retrieval recall@K for
the reviewed query set, citation validity, schema-valid report rate, tool-limit
compliance, and AI-unavailable fallback are more meaningful than a subjective
claim that an LLM is "accurate." The final README may cite only values generated
by this evaluation command.

The checked local corpus currently has three reviewed query cases. The latest
`pnpm runbooks:evaluate` run returned **3/3 expected runbooks in the top three
results (recall@3 = 1.00)**. This is a corpus-specific regression check, not a
claim of broad retrieval accuracy; rerun the command after corpus or ranking
changes.

## Read-only dashboard

The dashboard is a single authenticated local report page at
`GET /v1/releases/:releaseId/dashboard`, not an operational console. It reads a
persisted release by ID and displays:

1. immutable baseline/candidate image identity and Jenkins provenance;
2. stable/candidate metrics, policy violations, deterministic verdict, and
   confirmed traffic evidence;
3. investigation status, model metadata, validated claims, evidence citations,
   and separately labelled runbook citations; and
4. explicit local-demo limitations and the non-authoritative nature of AI text.

It contains no deploy, promote, rollback, retry, command, or free-form chat
control. The API serves a DTO that redacts secrets and raw telemetry fields;
the browser never receives a database, Jenkins, gateway, or MCP credential.

The UI uses the already persisted report rather than recomputing policy or
asking an LLM at page-load time. A browser acceptance test opens good, warning,
and bad fixture reports and confirms that the displayed verdict, citations, and
final routing match their immutable API artifact. Screenshots are useful demo
material but do not replace API/CI evidence.

## Final end-to-end demonstration

The final runner executes the existing good, warning, bad, telemetry-delay,
AI-unavailable, stale-generation, and RAG-retrieval fixtures from a clean local
Docker environment. It archives:

```text
release report JSON
selected evidence IDs and sanitized query rows
MCP tool-call audit (names/status/limits only)
investigation JSON and citation validation result
runbook corpus manifest and retrieval evaluation result
image IDs, gateway confirmations, and final routing state
dashboard screenshot (supplementary)
```

## Definition of done

Step 9 is complete when the committed corpus is ingested through
`pnpm runbooks:ingest`, `pnpm runbooks:evaluate` reports the bounded retrieval
results, the MCP safety fixtures and dashboard rendering tests pass, and the
database migration applies without manual edits. The final documentation
distinguishes:

- local Docker demonstration from production deployment control;
- deterministic release policy from non-authoritative AI explanation;
- live evidence citations from runbook/reference citations; and
- measured evaluation outcomes from future extensions.

## Interview framing

The end-to-end story is deliberately stronger than "I added RAG to a dashboard":
ReleaseGuard combines a deterministic deployment gate with MCP-based evidence
tools and versioned, PostgreSQL-backed runbook retrieval, then proves that the
LLM cannot cross its authority boundary even under failures or injected text.
