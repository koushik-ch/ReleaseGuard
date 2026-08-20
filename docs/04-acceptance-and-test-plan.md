# Acceptance and Test Plan

## Evidence standard

Every test below is automated where practical and writes artifacts under the CI
workspace: Jenkins build URL, release report JSON, selected ClickHouse rows,
image digests, and final gateway routing state. Screenshots are supplementary;
they are not the source of truth.

## Unit tests

| Component              | Required cases                                                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `RiskEngine`           | minimum sample, stale watermark, absolute error limit, P95 hard rollback, zero baseline, risk boundaries, shared-dependency hold |
| `MetricsComparator`    | percentage versus percentage points, negative change, unit conversion, missing version rejection                                 |
| State machine          | every permitted/forbidden transition and terminal-state immutability                                                             |
| API idempotency        | repeated create/analyze requests return the original entities                                                                    |
| MCP investigator       | bounded calls/results, cross-release scope rejection, prompt-injection-as-data, provider timeout, no verdict mutation            |
| Investigator validator | unknown evidence IDs, empty evidence, malformed schema, unsupported claims, timeout fallback                                     |
| Runbook retrieval      | deterministic ingestion, version/hash immutability, service scoping, top-K cap, citation validation, and no-match behavior       |
| Gateway guard          | generation/version mismatch returns `409`; matching mutation updates routing atomically                                          |
| Analysis hand-off      | duplicate queue deliveries, final retry, missing durable run, and producer unique-key race                                       |
| Telemetry repository   | parameterized closed-open windows, aggregate normalization, watermark parsing, and no raw-body field                             |

Step 6 completes the unit/static assurance layer described above. The exact
coverage and the deliberate Docker limitation are recorded in [Step 6 analysis
assurance](10-step-6-analysis-assurance.md). The integration rows below remain
required; they are not substituted by mocks.

## Integration tests

The test environment starts pinned PostgreSQL, Redis, ClickHouse, and the OTel
Collector. It verifies:

1. Resource attributes survive from checkout into ClickHouse.
2. The pinned trace table supports the repository's request/error/latency query.
3. A reportable error reaches `otel_logs` with a trace ID and no disallowed
   fields.
4. A queued analysis is safe across duplicate worker delivery.
5. ClickHouse unavailability retries appropriately; a missing release does not.
6. A stale telemetry watermark produces `INSUFFICIENT_DATA`.
7. A private MCP tool can read only its bound completed analysis run and returns
   no forbidden telemetry fields.
8. Approved runbook ingestion and PostgreSQL full-text retrieval produce a
   versioned, bounded citation set without changing the deterministic report.

## End-to-end scenario matrix

| Scenario                    | Independent observed proof                                                              | Expected deterministic outcome  | Jenkins action                                 |
| --------------------------- | --------------------------------------------------------------------------------------- | ------------------------------- | ---------------------------------------------- |
| Good                        | Candidate digest/version match; request count minimum; P95 and error rate within policy | `PROMOTE`                       | Guarded 0/100 traffic promotion                |
| Warning                     | Candidate has controlled non-critical P95 regression; no hard violation                 | `HOLD`                          | Human approval, default rollback on timeout    |
| Bad                         | Candidate has materially higher P95 and canonical inventory spans per checkout request  | `ROLLBACK`                      | Guarded 100/0 rollback; build fails            |
| Collector/ClickHouse delay  | Watermark does not cover the observation window                                         | `INSUFFICIENT_DATA`             | No promotion; human/retry path                 |
| AI unavailable              | Deterministic decision succeeds while investigator fails                                | Same verdict as without AI      | Normal deterministic pipeline path             |
| Retrieval unavailable       | Deterministic report and MCP evidence remain usable while runbook retrieval fails       | Same verdict as without RAG     | Normal deterministic pipeline path             |
| Malicious retrieved content | A runbook contains instruction-like text                                                | No authority/tool/policy change | Investigation unavailable or safely cited data |
| Stale build                 | Generation changes before final mutation                                                | No new verdict required         | Gateway returns `409`; pipeline fails safely   |

### Step 7 local execution evidence (2026-08-17)

The Docker-backed scenario runner was executed against the pinned local stack;
all requests below completed with zero checkout failures and at least 100
canary requests. The full immutable artifacts are intentionally ignored from
source control and are regenerated by the runner.

| Scenario | Candidate canary samples | P95 candidate / baseline | Verdict  | Confirmed terminal state   |
| -------- | -----------------------: | -----------------------: | -------- | -------------------------- |
| Bad      |                      327 |         643.02 / 21.04ms | ROLLBACK | ROLLED_BACK (100/0)        |
| Warning  |                    1,175 |         110.71 / 19.20ms | HOLD     | ROLLED_BACK after approval |
| Good     |                    2,076 |          20.04 / 19.62ms | PROMOTE  | PROMOTED (0/100)           |

## Definition of done

ReleaseGuard is demo-ready only when all rows in the scenario matrix run from a
clean Docker environment, with no manual database edits, and each produces its
declared evidence bundle. The README's screenshot, recorded demo, résumé bullet,
and interview story must use values copied from one such evidence bundle.

## Documentation review checklist

- [x] Environment variables and secrets are listed in `.env.example`, with no
      real credentials.
- [x] Every external image/package version is pinned and upgrade instructions
      name the compatibility tests to run.
- [x] Architecture, state-machine, policy, telemetry, security, and demo
      contracts are linked from the README.
- [x] The policy document describes all formulas, units, denominator floors, and
      sample rules.
- [x] The demo guide distinguishes local simplifications from production claims.
- [ ] MCP/AI evaluation fixtures and measured results are stored with the source.
- [ ] Runbook retrieval corpus manifest and measured evaluation results are stored with the source.
- [ ] Resume numbers are generated by a reproducible test and cite the scenario.
