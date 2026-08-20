#!/usr/bin/env bash
set -euo pipefail

if ! command -v docker >/dev/null 2>&1; then
  echo 'Docker CLI is required. Install or start Docker Desktop, then rerun pnpm verify:migrations.' >&2
  exit 1
fi

if [[ ! -f .env ]]; then
  echo 'Create .env from .env.example before verifying migrations.' >&2
  exit 1
fi

set -a
source .env
set +a

docker compose config --quiet
docker compose up -d postgres

for attempt in {1..30}; do
  if docker compose exec -T postgres pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null; then
    break
  fi

  if [[ "$attempt" == 30 ]]; then
    echo 'PostgreSQL did not become healthy.' >&2
    exit 1
  fi

  sleep 1
done

pnpm --filter @releaseguard/persistence prisma:migrate:deploy
pnpm --filter @releaseguard/persistence prisma:migrate:status

tables="$(docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")"

for table in \
  idempotency_records \
  release_leases \
  releases \
  analysis_runs \
  metric_snapshots \
  policy_violations \
  release_decisions \
  deployment_events; do
  if ! grep -qx "$table" <<<"$tables"; then
    echo "Migration did not create required table $table." >&2
    exit 1
  fi
done

echo 'Prisma migration deployment and required release-state tables verified.'
