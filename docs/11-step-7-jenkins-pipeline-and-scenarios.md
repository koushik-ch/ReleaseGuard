# Step 7: Jenkins Pipeline and Reproducible Scenarios

## Status

Step 7 is complete. It adds the only deployment actor in this MVP: a Jenkins
Pipeline that builds an immutable checkout candidate, changes guarded gateway
traffic, requests deterministic analysis, and records promotion or rollback
only after a gateway acknowledgement. ReleaseGuard itself has no Jenkins,
Docker, or gateway credential.

The pipeline was not executed in a Jenkins controller during this step. Its
same Node runner and Docker commands were executed locally against Docker
Desktop on 2026-08-17; the results are recorded below. A Jenkins controller
still needs the two documented credential IDs before this file can be exercised
as a controller-backed job.

## Files delivered

| File                                                                                                    | Responsibility                                                                                              |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [`Jenkinsfile`](../Jenkinsfile)                                                                         | Declarative Jenkins workflow, credentials boundaries, manual input, artifact archival, and failure recovery |
| [`scripts/run-release-scenario.mjs`](../scripts/run-release-scenario.mjs)                               | Reusable two-phase agent-side deployment runner; no shell interpolation of JSON                             |
| [`scripts/generate-demo-traffic.mjs`](../scripts/generate-demo-traffic.mjs)                             | Bounded 30+ second concurrent checkout traffic generator with canary-count enforcement                      |
| [`packages/domain/src/deployment.ts`](../packages/domain/src/deployment.ts)                             | Pure validation of gateway confirmation evidence and terminal deployment semantics                          |
| [`apps/releaseguard-api/src/release.repository.ts`](../apps/releaseguard-api/src/release.repository.ts) | Transactional confirmation-event persistence, terminal transition, and lease release                        |
| [`apps/checkout/src/scenario.ts`](../apps/checkout/src/scenario.ts)                                     | Candidate behavior profiles baked into the checkout image                                                   |

## Pipeline stages and authority boundary

```text
Jenkins agent
  -> checkout / format / lint / typecheck / unit tests
  -> build explicit local images
  -> start pinned Compose dependencies + apply migrations
  -> build selected candidate image and deploy it at 0%
  -> create release + guard 80/20 gateway update
  -> generate controlled traffic + queue analysis
  -> read immutable report
  -> promote, request constrained approval, or roll back
  -> record gateway confirmation + archive JSON artifacts

ReleaseGuard API and worker
  -> persist state, metrics, policy violations, decision, and deployment events
  -> never call Docker, Jenkins, or the gateway mutation endpoint
```

The Jenkins agent obtains two separate secret-text credentials only inside
stages that need them:

| Jenkins credential ID        | Environment variable         | Scope                           |
| ---------------------------- | ---------------------------- | ------------------------------- |
| `releaseguard-api-token`     | `RELEASEGUARD_JENKINS_TOKEN` | Release API control-plane calls |
| `releaseguard-gateway-token` | `GATEWAY_ADMIN_TOKEN`        | Guarded gateway traffic changes |

No token is committed, emitted in artifacts, or supplied to the policy worker.

## Scenario contract

`SCENARIO` is a Jenkins choice parameter. It selects Docker build arguments;
it never changes the policy input or supplies an expected verdict after
telemetry collection.

| Scenario  | Baked candidate behavior                       | Expected verdict | CI action                                                       |
| --------- | ---------------------------------------------- | ---------------- | --------------------------------------------------------------- |
| `good`    | Batched inventory lookup, no added delay       | `PROMOTE`        | Guarded 0/100 promotion                                         |
| `warning` | Batched lookup plus 90 ms delay                | `HOLD`           | Restricted Jenkins input; timeout follows failure rollback path |
| `bad`     | 600 ms delay plus sequential inventory fan-out | `ROLLBACK`       | Guarded 100/0 rollback, then deployment build fails             |

The runner sends a two-item cart for 35 seconds at concurrency eight. It
requires at least 100 successful canary responses, rejects traffic failures,
and gives the analysis worker a closed-open observation window captured by the
release state machine.

## Image and source identity

Before any traffic is changed, the runner verifies all of the following:

1. The exact candidate image was built with the requested scenario and version.
2. The recreated `checkout-canary` container uses that image ID.
3. `GET /identity` inside that container reports the same baked version and
   scenario.
4. The gateway reports that candidate version before the release record is
   created.

The local Compose demonstration records Docker `Image.Id` values. They are
immutable local content identifiers, not registry manifest digests. In Jenkins,
`commitSha` is populated from `GIT_COMMIT` or `git rev-parse HEAD`. A local
workspace without an initial commit records an explicitly labelled
`local-image:<image-id>` value instead of fabricating a Git SHA.

## Deployment evidence and recovery

Every gateway mutation includes the release ID, candidate version, expected
generation, and desired stable/canary weights. The gateway rejects stale or
mismatched mutations. A successful mutation must return exactly the next
generation and requested state before the runner proceeds.

Immediately after the 80/20 acknowledgement, the runner writes a
`canary-active` artifact. That happens before traffic generation or analysis.
If a later command fails, Jenkins post-failure execution invokes the runner in
rollback mode using that artifact. The domain state machine permits emergency
transition to `ROLLING_BACK` from every non-terminal state, so an analysis
failure cannot leave an acknowledged canary without a rollback route.

Finalization posts an immutable deployment confirmation:

| Action                | Required current release state | Confirmed traffic     | Terminal state |
| --------------------- | ------------------------------ | --------------------- | -------------- |
| `CANARY_STARTED`      | `COLLECTING`                   | 80 stable / 20 canary | none           |
| `PROMOTION_CONFIRMED` | `PROMOTING`                    | 0 stable / 100 canary | `PROMOTED`     |
| `ROLLBACK_CONFIRMED`  | `ROLLING_BACK`                 | 100 stable / 0 canary | `ROLLED_BACK`  |

Repeated finalization first checks the authoritative API release state. An
artifact and live release that agree on the requested terminal state make the
operation a no-op; an opposite terminal state fails. This makes Jenkins
`post { failure { ... } }` safe after an intentional rollback has already
completed and prevents a tampered or stale artifact from deciding an action.

If a network failure happens after the gateway has accepted a final traffic
change but before the API response reaches Jenkins, the next finalization
first reads gateway health. It accepts the already-applied route only when the
release ID, candidate version, weights, and `expectedGeneration + 1` all
match, then records the missing API confirmation. Other generation mismatches
fail closed. The runner deliberately leaves an incomplete finalization in its
non-terminal mutation state; the Jenkins failure handler can therefore retry
the safe rollback rather than finding an unrecoverable `FAILED` release.

## Pinned telemetry compatibility

The local run verified that Collector Contrib `0.153.0` writes ClickHouse
`otel_traces` enum strings as `SpanKind = 'Server'` and `StatusCode = 'Error'`.
The worker configuration defaults and `.env.example` use exactly those values.
The OpenTelemetry SDK symbolic names (`SPAN_KIND_SERVER`,
`STATUS_CODE_ERROR`) are not ClickHouse stored values and would yield empty
analysis queries.

Run `pnpm verify:telemetry` whenever the collector or ClickHouse pins change.

## Local evidence recorded on 2026-08-17

Docker Desktop was used with the pinned Compose images. Each run used a unique
local `BUILD_NUMBER`, created one release record, generated the full traffic
window, persisted a report, and then completed its guarded final action.

| Scenario | Canary traffic successes | Candidate / stable P95 | Risk score | Verdict    | Terminal result                    |
| -------- | -----------------------: | ---------------------: | ---------: | ---------- | ---------------------------------- |
| Bad      |                      375 |      643.02 / 21.04 ms |        100 | `ROLLBACK` | `ROLLED_BACK`, 100/0               |
| Warning  |                    1,358 |      110.71 / 19.20 ms |         35 | `HOLD`     | `ROLLED_BACK`, after approval path |
| Good     |                    2,384 |       20.04 / 19.62 ms |       2.17 | `PROMOTE`  | `PROMOTED`, 0/100                  |

The generated JSON artifacts are intentionally excluded from source control.
They can be recreated with the commands below and are archived by Jenkins.

The recovery branch was also exercised on the warning scenario. A controlled
100/0 gateway acknowledgement was made at generation 2 before the runner was
allowed to finalize. The runner recognized the exact release ID, candidate,
weights, and generation from gateway health, skipped a duplicate mutation,
persisted `ROLLBACK_CONFIRMED`, and ended at `ROLLED_BACK` with no remaining
lease.

## Re-run procedure

```bash
cp .env.example .env                    # only if it does not already exist
pnpm demo:images:build
pnpm verify:infra
pnpm verify:migrations
pnpm verify:telemetry
docker compose up -d --no-build \
  releaseguard-api releaseguard-worker inventory checkout-stable checkout-canary gateway

BUILD_NUMBER=good-local node scripts/run-release-scenario.mjs \
  --phase prepare --scenario good --artifact artifacts/good.json
node scripts/run-release-scenario.mjs \
  --phase finalize --action PROMOTE --artifact artifacts/good.json
```

Use `warning` with a deliberate `ROLLBACK` or approved `PROMOTE`; use `bad`
with `ROLLBACK`. Never use the local Docker socket mounting pattern as a
production deployment architecture.

## Verification performed

```text
pnpm format
pnpm lint
pnpm test          # 48 tests passing
pnpm typecheck
pnpm verify:infra
pnpm verify:migrations
pnpm verify:telemetry
```

The Jenkinsfile itself has not been run by a Jenkins controller in this
workspace. Its requirements are a Jenkins agent with Node 24/Corepack, pnpm,
Docker Compose access for this local demonstration, and the two credential IDs
above. Controller execution is the deployment-environment handoff, not a claim
made by the local scenario evidence.
