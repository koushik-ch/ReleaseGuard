# Step 2 — Demo Services and Guarded Routing

## Scope

Step 2 adds exactly four runtime containers: gateway, checkout stable, checkout
canary, and inventory. It does not add telemetry, persistence, Jenkins, or AI.

## Artifact contract

The production-style Compose file never has `build:` for deployment services.
The local build command creates four explicit image tags:

```text
releaseguard/inventory:0.1.0
releaseguard/gateway:0.1.0
releaseguard/checkout:<BASELINE_VERSION>
releaseguard/checkout:<CANDIDATE_VERSION>
```

Compose starts those exact tags with `pull_policy: never`. The stable and canary
are built under distinct immutable tags. Their scenario and `service.version`
are Docker build arguments baked into each checkout image; Compose does not
override them at runtime. A later Jenkins step records the local image content
identifier with the release.

## Routing contract

Gateway begins with stable 100% and canary 0%. It permits an update only when
the caller has the gateway admin token and supplies the expected deployment
generation and candidate version. A successful change increments the generation.

```text
POST /admin/traffic
  expected generation + expected candidate version match
  -> atomically replace weights and increment generation

stale generation or candidate version mismatch
  -> reject without changing traffic
```

Client-supplied ReleaseGuard headers are discarded. Gateway creates trusted
internal headers for the selected checkout target; checkout rejects direct
requests without the internal routing token.

## Scenario behavior

- Stable always performs one inventory batch lookup.
- A `good` candidate performs the same batch lookup.
- A `warning` candidate waits an additional 90ms before the batch lookup.
- A `bad` candidate adds a deterministic 600ms delay and performs one
  sequential inventory lookup per cart item, crossing the local P95 rollback
  rule with a visible fan-out explanation.

The traffic verifier uses two cart items. Step 3 will add trace spans around
these operations and prove the downstream fan-out through ClickHouse.

## Commands

After Docker Desktop is available:

```bash
cp .env.example .env
pnpm demo:images:build
pnpm verify:infra
pnpm verify:services
```

`verify:services` starts the containers, verifies gateway health, makes a
guarded 80/20 traffic update, and sends a checkout through the gateway.

For a Docker-independent runtime acceptance check after `pnpm build`, run:

```bash
pnpm test:services:local
```

It launches the four compiled services on temporary local ports, verifies the
80/20 update, proves a stale update is rejected with HTTP 409, then temporarily
routes 100% to the candidate to prove gateway-to-canary forwarding and trusted
release metadata. It always terminates its child processes before exit.
