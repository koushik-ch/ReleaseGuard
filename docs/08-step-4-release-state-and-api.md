# Step 4 — Durable Release State and the Control-Plane API

## Purpose and boundary

This step turns a proposed canary release into an authoritative PostgreSQL record. It deliberately does **not** deploy a canary, query ClickHouse, make a promotion decision, or call Jenkins. Step 5 adds the separate worker that consumes an explicitly requested analysis run; the API still does not make the decision itself.

The Step 4 API foundation owns four responsibilities:

1. Accept a fully identified release request from Jenkins.
2. Make retries safe through idempotency records.
3. Grant one expiring, renewable service lease.
4. Enforce the release state machine transactionally.

Step 5 adds one deliberately bounded extension: create or reuse the durable
analysis run for a closed observation window and publish its deterministic queue
job. It does not let the API calculate or alter a verdict.

This boundary lets a later worker crash and be restarted without losing which release it was operating on, while the API never needs permission to change gateway traffic or deploy containers.

## Source-of-truth model

The shared Prisma schema is [here](../packages/persistence/prisma/schema.prisma) and the reviewed initial migration is [here](../packages/persistence/prisma/migrations/20260816220000_initial_release_state/migration.sql). Do not alter one without producing and reviewing the corresponding change in the other. Step 5's additive analysis migration is documented separately in [Step 5](09-step-5-analysis-worker-and-policy.md).

| Table                 | Responsibility                                                 | Important constraints                                                      |
| --------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `releases`            | Immutable release identity plus evolving workflow state        | Natural unique key: `(service, candidate_version, jenkins_build_number)`   |
| `release_leases`      | Exactly one active control-plane owner per service             | `service` primary key, one lease per release, random UUID capability token |
| `idempotency_records` | Maps an API retry key to a specific create command and release | Unique `(operation, idempotency_key)` and a SHA-256 request fingerprint    |

The `releases` row persists baseline and candidate **image digests**, not tags. Tags are mutable labels; a digest makes the exact artifact used for a decision demonstrable. It stores the commit, gateway deployment generation, canary percentage, observation window, policy version and JSON policy snapshot, change summary, scenario, and Jenkins build provenance. A later report can therefore say what evidence was judged against which policy—not merely what version happened to be current at query time.

## State machine

The readable and unit-tested rule is in [the domain package](../packages/domain/src/index.ts). Prisma's `ReleaseStatus` enum contains the same values. A transition is accepted only when its supplied `expectedStatus` matches the row in the same serializable transaction.

```text
CREATED -> CANARY_DEPLOYING -> WARMING_UP -> COLLECTING -> ANALYSIS_QUEUED
        -> ANALYZING -> REPORT_READY

REPORT_READY -> PROMOTING -> PROMOTED
REPORT_READY -> AWAITING_APPROVAL -> PROMOTING -> PROMOTED
REPORT_READY -> AWAITING_APPROVAL -> ROLLING_BACK -> ROLLED_BACK
REPORT_READY -> ROLLING_BACK -> ROLLED_BACK

any non-terminal state -> ROLLING_BACK -> ROLLED_BACK  (emergency evacuation)
any non-terminal state -> FAILED                         (no safe confirmation possible)
```

`PROMOTED`, `ROLLED_BACK`, and `FAILED` are terminal. They never transition again; a retry is a new release. An emergency rollback edge is available from every non-terminal state so Jenkins can evacuate acknowledged canary traffic if collection or analysis fails. Entering `COLLECTING` records `observation_started_at`; entering `ANALYSIS_QUEUED` records `observation_ended_at`; a terminal state records `completed_at` and deletes the lease. This prevents a completed release from silently retaining the right to act on a service.

## Concurrency, leases, and retries

`POST /v1/releases` requires `Idempotency-Key` and a Jenkins bearer token. The command is canonicalized with recursively sorted JSON keys and then SHA-256 hashed.

| Situation                                              | Result                                                                                        |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| New key, no active lease for the service               | Create release, lease, and idempotency record in one serializable transaction; respond `201`. |
| Same key, same command fingerprint                     | Return the original release and current lease; respond `200`.                                 |
| Same key, different command fingerprint                | `409 IdempotencyKeyReuseError`; one key cannot mean two releases.                             |
| Same natural release identity, same command, new key   | Add an idempotency mapping and return the existing release; respond `200`.                    |
| Same natural identity, different command               | `409 ReleaseIdentityConflictError`.                                                           |
| Different release while the service lease is unexpired | `409 ACTIVE_RELEASE_LEASE`, including holder ID and expiry but never its token.               |

The repository uses PostgreSQL `Serializable` transactions and retries only Prisma serialization or unique-key races (`P2034`, `P2002`) up to three times. Thus two duplicate Jenkins webhooks cannot both create a service lease: one succeeds; the other retries and observes the idempotency record or active lease. There is no read-then-write gap outside a transaction.

A lease is a time-bounded capability, not a process lock. Its UUID token is returned only through the authenticated API and must be sent as `x-releaseguard-lease-token` to renew. Renewal is one conditional update: `release_id`, token, and `expires_at > now` must all match. An expired or replaced holder receives `409 ReleaseLeaseLostError` and must not continue deployment or traffic work.

`POST /v1/releases/:releaseId/transitions` receives `expectedStatus` and `nextStatus`. The pure domain rule rejects illegal edges before the database. The repository then atomically updates only `WHERE id = ? AND status = expected`; zero changed rows are re-read inside the transaction to distinguish `404` from `409 ReleaseStateConflictError`. This is optimistic concurrency control: a stale worker cannot overwrite a newer state.

## HTTP contract

All endpoints except `/health` require this header:

```http
Authorization: Bearer $RELEASEGUARD_JENKINS_TOKEN
```

| Endpoint                                      | Required extra input                                           | Success                  | Safety behavior                                                                 |
| --------------------------------------------- | -------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------- |
| `GET /health`                                 | none                                                           | `200`                    | Liveness only; it does not query the database.                                  |
| `POST /v1/releases`                           | `Idempotency-Key` (16–256 characters), immutable-artifact body | `201` new / `200` replay | Validates image digests, commit SHA, bounded policy JSON, and release identity. |
| `GET /v1/releases/:releaseId`                 | UUID path parameter                                            | `200`                    | Reads the canonical persisted release.                                          |
| `POST /v1/releases/:releaseId/transitions`    | `{ expectedStatus, nextStatus }`                               | `200`                    | State-machine and optimistic concurrency checks.                                |
| `POST /v1/releases/:releaseId/analyses`       | A release in `ANALYSIS_QUEUED` with a closed window            | `201` new / `200` replay | Creates/reuses one durable run then publishes its deterministic BullMQ job.     |
| `POST /v1/releases/:releaseId/lease/renewals` | `x-releaseguard-lease-token` UUID                              | `200`                    | Renews only a still-owned, unexpired lease.                                     |

A release-create body must include immutable SHA-256 digests, a lowercase hexadecimal Git SHA, a non-negative deployment generation, a 1–100 canary percentage, and a complete versioned JSON policy snapshot. The snapshot must contain every deterministic policy field and its `version` must equal `policyVersion`; malformed or partial snapshots are rejected rather than silently acquiring later defaults. The successful response includes the lease token because Jenkins needs it for later guarded work. Treat it as a short-lived secret: do not print it in Jenkins logs, attach it to an artifact, or expose it to a browser.

## Prisma 7 and migration workflow

Prisma 7 uses `prisma.config.ts` for the datasource URL and the generated client uses the PostgreSQL adapter at runtime. The CLI config has a harmless fallback URL only so `validate` and `generate` work with no `.env`; runtime startup strictly requires `DATABASE_URL` and `RELEASEGUARD_JENKINS_TOKEN`.

The workspace explicitly allow-lists only Prisma's engine install hook and runtime-version guard in `pnpm-workspace.yaml`. That permits the pinned CLI to set up its platform query/migration engines while retaining `verifyDepsBeforeRun: error` for every other package.

Run this on a machine with Docker Desktop:

```bash
cp .env.example .env
pnpm build
pnpm verify:migrations
pnpm demo:images:build
docker compose up -d releaseguard-api
curl --fail http://localhost:3000/health
```

`verify:migrations` starts only PostgreSQL, deploys the reviewed migration with `prisma migrate deploy`, checks `prisma migrate status`, and verifies the three required tables. It is deliberately separate from the API image: implicit startup migrations make deployment order and rollback behavior harder to reason about.

For a schema change, use `pnpm --filter @releaseguard/persistence exec prisma migrate dev --config prisma.config.ts` only against a disposable local database, inspect the generated SQL, commit that migration, then validate with `pnpm verify:migrations`. Production-like paths use `migrate deploy`, never `migrate dev`.

## Verification and deferred work

The unit tests cover forward transitions, failure from every non-terminal state, terminal immutability, canonical fingerprints, accepted request input, and rejection of mutable image tags. The build generates the Prisma client from the schema and compiles the API against it.

Database execution remains environment-dependent. The repository includes `verify:migrations`, but no claim should be made that a migration ran until Docker was available and that command passed in the target environment.

Step 5 now provides the BullMQ worker, normalized ClickHouse evidence, and durable deterministic policy verdicts; see [its implementation document](09-step-5-analysis-worker-and-policy.md). Jenkins is still the only future actor permitted to change gateway traffic or stop containers, while AI and the dashboard remain future read-only consumers of durable evidence.
