#!/usr/bin/env bash
set -euo pipefail

if ! command -v docker >/dev/null 2>&1; then
  echo 'Docker CLI is required. Install or start Docker Desktop, then rerun pnpm verify:infra.' >&2
  exit 1
fi

if [[ ! -f .env ]]; then
  echo 'Create .env from .env.example before verifying infrastructure.' >&2
  exit 1
fi

# Compose loads .env itself, but the direct ClickHouse verification below also
# needs the same non-secret local configuration in this shell.
set -a
source .env
set +a

docker compose config --quiet
docker compose up -d postgres redis clickhouse otel-collector
docker compose ps

curl --fail --silent --show-error http://localhost:"${OTEL_HEALTH_PORT:-13133}"/
docker compose exec -T clickhouse clickhouse-client \
  --user "${CLICKHOUSE_USER}" \
  --password "${CLICKHOUSE_PASSWORD}" \
  --database "${CLICKHOUSE_DB}" \
  --query 'SHOW TABLES'
