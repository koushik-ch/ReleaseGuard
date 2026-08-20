# Step 3 — OpenTelemetry and Sanitized Error Logging

## Scope

Step 3 makes the Step 2 request path observable without adding release
persistence, the policy worker, Jenkins, AI, or a dashboard. It instruments
only operations that later analysis will use; health and administrative traffic
are intentionally excluded.

## Signal flow

```text
client
  -> gateway.checkout (server span)
  -> checkout.request (canonical server span)
  -> inventory.batch_lookup | inventory.single_lookup (canonical server span)
  -> OTLP/protobuf over HTTP
  -> pinned Collector
  -> pinned ClickHouse traces/logs tables
```

The gateway injects standard W3C trace context into the trusted internal call.
Checkout forwards that context and the already-trusted release metadata to the
private inventory service. The application never trusts a client-supplied
ReleaseGuard header.

The Collector applies both a memory limiter and a one-second batch processor
before the ClickHouse exporter. Its bounded sending queue remains enabled for
backpressure. These serve different purposes: batching controls efficient
inserts, while the queue absorbs brief downstream disruption.

## Resource identity

Every process starts telemetry before it creates the Nest application. Its
resource has exactly these mandatory attributes:

| Attribute                     | Value                                                 |
| ----------------------------- | ----------------------------------------------------- |
| `service.name`                | `gateway`, `checkout-service`, or `inventory-service` |
| `service.version`             | Explicit immutable runtime version                    |
| `deployment.environment.name` | `DEPLOYMENT_ENVIRONMENT` (normally `demo`)            |
| `service.instance.id`         | Explicit override or a process-specific fallback      |

`GATEWAY_SERVICE_VERSION` is independent of the gateway image name so the
version sent to telemetry remains explicit and reviewable. Checkout stable,
checkout canary, and inventory use their `SERVICE_VERSION` container variable.

## Canonical spans

| Span                      | Producer  | Required attributes                                                          |
| ------------------------- | --------- | ---------------------------------------------------------------------------- |
| `gateway.checkout`        | gateway   | HTTP route plus trusted release metadata when a release is active            |
| `checkout.request`        | checkout  | `releaseguard.release_id`, `releaseguard.channel`, `releaseguard.generation` |
| `inventory.batch_lookup`  | inventory | `inventory.item_count` and trusted release metadata                          |
| `inventory.single_lookup` | inventory | `inventory.item_count = 1` and trusted release metadata                      |

The baseline/good/warning variants produce one batch lookup for a checkout.
The bad variant produces one sequential `inventory.single_lookup` span per cart
product. This is the measured fan-out difference; Step 5 will calculate it as
canonical inventory spans divided by distinct checkout traces, never by total
spans in a trace.

## Error and local logging policy

Only handled, reportable request failures become OTLP logs. The reporter emits
a safe class name, a fixed message template, operation, status, duration,
trace ID, and release ID when present. It deliberately excludes raw exception
messages, stacks, headers, cookies, authorization, request/response bodies,
and all user fields.

The Pino configuration applies a second line of defense by redacting known
credential/body paths. Application code submits only the allowlisted error
fields to Pino; it never passes an error object. This two-layer design means a
future logging call has to defeat both code review and the logger policy before
sensitive input can reach local output.

## Configuration and local verification

Compose supplies `http://otel-collector:4318` to application containers. A
host-run process uses `OTEL_EXPORTER_OTLP_ENDPOINT` from `.env`; disable exports
for a focused local service test with `TELEMETRY_ENABLED=false`.

```bash
cp .env.example .env
pnpm demo:images:build
pnpm verify:telemetry
```

`verify:telemetry` starts only ClickHouse and the pinned Collector, waits for
Collector health, runs `DESCRIBE TABLE` for both generated tables, and rejects
the run if the columns required by the future typed query repository are absent.
Its schema output is deliberately CI-artifact-friendly; capture it whenever the
Collector or ClickHouse image pin changes. It does not assume schemas from a
different exporter version.

After `pnpm build`, a Docker-independent emission check can be run with:

```bash
pnpm test:telemetry:local
```

It launches the four compiled services plus a disposable local OTLP/protobuf
receiver, executes a successful and failing canary checkout, and proves that
non-empty `/v1/traces` and `/v1/logs` protobuf payloads arrive. It does not
claim ClickHouse storage compatibility; that is the separate responsibility of
`verify:telemetry`.

## Boundaries intentionally deferred

This step sends signals and proves the storage schema contract. It does not
make a promotion decision, define a telemetry watermark, calculate percentiles,
or query ClickHouse from application code. Those responsibilities begin in
Steps 4–6, where they can be tested against persisted release windows.
