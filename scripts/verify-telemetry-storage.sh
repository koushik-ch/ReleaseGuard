#!/usr/bin/env bash
set -euo pipefail

if ! command -v docker >/dev/null 2>&1; then
  echo 'Docker CLI is required. Install or start Docker Desktop, then rerun pnpm verify:telemetry.' >&2
  exit 1
fi

if [[ ! -f .env ]]; then
  echo 'Create .env from .env.example before verifying telemetry.' >&2
  exit 1
fi

set -a
source .env
set +a

required_trace_columns=(TraceId SpanName Timestamp Duration ResourceAttributes SpanAttributes StatusCode)
required_log_columns=(TraceId Timestamp SeverityText Body ResourceAttributes LogAttributes)

docker compose config --quiet
docker compose up -d clickhouse otel-collector

for attempt in {1..45}; do
  if curl --fail --silent --show-error "http://localhost:${OTEL_HEALTH_PORT}/" >/dev/null; then
    break
  fi

  if [[ "$attempt" == 45 ]]; then
    echo 'OpenTelemetry Collector did not become healthy.' >&2
    exit 1
  fi

  sleep 1
done

trace_schema="$(docker compose exec -T clickhouse clickhouse-client \
  --user "$CLICKHOUSE_USER" \
  --password "$CLICKHOUSE_PASSWORD" \
  --database "$CLICKHOUSE_DB" \
  --query 'DESCRIBE TABLE otel_traces FORMAT TSV')"
log_schema="$(docker compose exec -T clickhouse clickhouse-client \
  --user "$CLICKHOUSE_USER" \
  --password "$CLICKHOUSE_PASSWORD" \
  --database "$CLICKHOUSE_DB" \
  --query 'DESCRIBE TABLE otel_logs FORMAT TSV')"

for column in "${required_trace_columns[@]}"; do
  if ! grep -q "^${column}" <<<"$trace_schema"; then
    echo "otel_traces is missing required column ${column}." >&2
    exit 1
  fi
done

for column in "${required_log_columns[@]}"; do
  if ! grep -q "^${column}" <<<"$log_schema"; then
    echo "otel_logs is missing required column ${column}." >&2
    exit 1
  fi
done

echo 'otel_traces schema (capture this output as a CI artifact when pins change):'
printf '%s\n' "$trace_schema"
echo 'otel_logs schema (capture this output as a CI artifact when pins change):'
printf '%s\n' "$log_schema"
echo 'Pinned Collector and ClickHouse telemetry storage contract verified.'
