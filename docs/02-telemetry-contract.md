# Telemetry Contract

## Objective

Telemetry must let an analysis run answer four questions with a single,
reproducible observation window:

1. Did candidate checkout requests fail more often?
2. Did candidate checkout requests become slower?
3. Which canonical downstream operation differs per checkout request?
4. Are there sanitized error signatures correlated by trace ID?

No decision query relies on guessing which container emitted a trace.

## Required resource and span attributes

Every service process sets its OpenTelemetry resource at startup, before NestJS
or any instrumented library loads:

```text
service.name                 gateway | checkout-service | inventory-service
service.version              immutable image version
deployment.environment.name  demo
service.instance.id          container-specific identifier
```

The checkout request handler reads the gateway's trusted internal routing header
and adds these attributes to its server span:

```text
releaseguard.release_id
releaseguard.channel         stable | canary
releaseguard.generation
```

The gateway must remove any client-provided version of these headers before
routing. It writes them only on its internal request to checkout.

The canonical business spans are:

```text
checkout.request
inventory.batch_lookup       stable and good candidate
inventory.single_lookup      bad candidate, once per requested product
```

Each inventory span includes `inventory.item_count`. The analysis never counts
all spans in a trace: it selects one canonical operation and divides by
`countDistinct(TraceId)` of the corresponding checkout request set.

## Collector contract

The pinned OpenTelemetry Collector Contrib image receives OTLP over HTTP and
gRPC and exports **both** traces and logs to the pinned ClickHouse image. The
configuration includes:

```text
receivers:  otlp
processors: memory_limiter, batch
exporters:  clickhouse
pipelines:  traces, logs
```

The pinned ClickHouse exporter still has its own bounded sending queue; the
Collector batch processor is present because the exporter documentation calls
for batched inserts into the MergeTree tables.

The exporter image/version and generated schema are not assumed. Startup health
checks verify the Collector is exporting; integration tests execute `DESCRIBE
TABLE observability.otel_traces` and `DESCRIBE TABLE observability.otel_logs`.
The table definitions are captured in test artifacts whenever dependencies are
upgraded.

## Query conventions

The repository exposes typed telemetry methods and parameterized queries only.
Raw SQL does not appear in the risk engine or controller.

```sql
-- Pseudocode: values and table types are verified against the pinned exporter.
SELECT
  ResourceAttributes['service.version'] AS version,
  count() AS requests,
  countIf(StatusCode = 'Error') AS errors,
  quantile(0.95)(Duration) / 1000000 AS p95_ms
FROM observability.otel_traces
WHERE ServiceName = {checkoutService:String}
  AND SpanKind = 'Server'
  AND SpanAttributes['releaseguard.release_id'] = {releaseId:String}
  AND Timestamp >= {windowStart:DateTime64}
  AND Timestamp < {windowEnd:DateTime64}
GROUP BY version
```

The string representations of `SpanKind` and `StatusCode` are a compatibility
boundary, not a universal OpenTelemetry constant. The integration tests enforce
the values emitted by the pinned collector. Health-check and administrative
routes are excluded with a tested route filter.

## Error-log contract

The `TelemetryErrorReporter` emits OTLP logs only for reportable errors. Every
record has:

```text
timestamp, severity, service.name, service.version, trace_id,
releaseguard.release_id, operation, error.class, error.message_template,
http.response.status_code, duration_ms
```

It must not emit headers, cookies, authorization values, request/response
bodies, emails, payment data, raw stack traces, or arbitrary user input. Pino
logs use the same redaction policy and include the active trace ID for local
debugging. The reporter uses a fixed message template selected from status/error
class; it never copies an exception message into a span, log, or Pino record.

## Telemetry readiness gate

Before decision evaluation, the worker checks the maximum timestamp of eligible
checkout server spans. The watermark must be no older than
`windowEnd - telemetryLagTolerance`; otherwise the verdict is
`INSUFFICIENT_DATA`. This prevents a quick ClickHouse/Collector delay from being
misread as a healthy canary.
