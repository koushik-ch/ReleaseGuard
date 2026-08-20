# Step 1 — Workspace and Infrastructure Foundation

**Completion status:** Complete. Workspace, dependency lockfile, static checks,
and build verification pass. Docker Compose startup remains pending until Docker
Desktop or another Docker CLI runtime is installed on the host.

## Purpose

Step 1 creates the executable foundation for ReleaseGuard without claiming that
any application behavior exists yet. It establishes one package manager, one
TypeScript standard, a local-only environment contract, and pinned services that
later steps depend on.

## Workspace decisions

- **pnpm workspace:** packages under `apps/*` and `packages/*` will share one
  lockfile and install consistently on developer machines and Jenkins agents.
- **Node 24.19.0:** recorded in `.nvmrc`; the root engine range allows the
  current development runtime but CI must use the pinned LTS image/version.
- **Strict TypeScript:** nullability, unchecked indexed access, unused symbols,
  and module boundaries are enforced from the beginning.
- **Exact dependency versions:** `pnpm-workspace.yaml` prevents floating version ranges;
  `pnpm-lock.yaml` becomes the final install authority after dependencies are
  installed.
- **Explicit build approval:** pnpm permits the `esbuild` binary setup required
  by Vitest and rejects every other dependency build script until it is reviewed.

## Local infrastructure

`docker-compose.yml` defines the local infrastructure boundary established in
Step 1. Later completed steps add the API and worker as explicit images; Compose
never builds an application image implicitly.

```text
PostgreSQL       durable release state (future Step 4)
Redis            BullMQ backing store (Step 5)
ClickHouse       trace/log analytics (Step 3)
OTel Collector   receives traces and logs (Step 3)
```

The Collector already declares both `traces` and `logs` pipelines. This closes a
critical design gap early: Pino stdout alone will never be treated as ClickHouse
logs.

## Verification commands

```bash
pnpm install
pnpm verify:workspace
pnpm typecheck
pnpm lint
pnpm test
```

After Docker Desktop is available:

```bash
cp .env.example .env
pnpm verify:infra
```

`verify:infra` validates Compose interpolation, starts the four infrastructure
services, checks the Collector health endpoint, and confirms ClickHouse is
reachable. Step 3 adds the stricter requirement to inspect the exporter-created
tables and execute real telemetry queries.

## Constraints for later steps

- Do not change a pinned image/dependency version without extending the
  compatibility checks.
- Do not put actual credentials in `.env.example` or commit `.env`.
- Do not add an application service to Compose until its container/image,
  environment variables, health check, and acceptance test are defined.
