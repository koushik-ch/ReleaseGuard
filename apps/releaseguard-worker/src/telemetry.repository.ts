import type {
  ErrorSignature,
  MetricSnapshot,
  OperationSummary,
  ReleaseTelemetryQuery,
  SlowOperationSummary,
  TelemetryRepository,
} from '@releaseguard/domain';
import type { ClickHouseClient } from '@clickhouse/client';

import type { WorkerConfig } from './runtime-config.js';

interface ClickHouseResult {
  json(): Promise<unknown>;
}

/** Minimal query boundary that makes ClickHouse SQL contract-testable without a server. */
export interface ClickHouseQueryClient {
  query(options: {
    readonly format: 'JSONEachRow';
    readonly query: string;
    readonly query_params: Record<string, string>;
  }): Promise<ClickHouseResult>;
}

interface MetricRow {
  readonly error_rate: number | string;
  readonly p50_latency_ms: number | string;
  readonly p95_latency_ms: number | string;
  readonly p99_latency_ms: number | string;
  readonly request_count: number | string;
  readonly server_error_count: number | string;
  readonly version: string;
}

interface WatermarkRow {
  readonly watermark: string | null;
}

interface OperationRow {
  readonly channel: string;
  readonly checkout_trace_count: number | string;
  readonly operation: string;
  readonly operation_count: number | string;
}

interface SlowOperationRow {
  readonly operation: string;
  readonly p95_latency_ms: number | string;
  readonly span_count: number | string;
}

interface ErrorSignatureRow {
  readonly error_class: string;
  readonly message_template: string;
  readonly occurrence_count: number | string;
  readonly operation: string;
  readonly trace_count: number | string;
}

export class TelemetryUnavailableError extends Error {
  public constructor(cause: unknown) {
    super('ClickHouse telemetry query failed.');
    this.name = 'TelemetryUnavailableError';
    this.cause = cause;
  }
}

/**
 * The only location containing ClickHouse SQL. All values travel as typed
 * parameters; domain policy code sees normalized millisecond metrics only.
 */
export class ClickHouseTelemetryRepository implements TelemetryRepository {
  private readonly client: ClickHouseQueryClient;

  public constructor(
    client: ClickHouseClient | ClickHouseQueryClient,
    private readonly config: WorkerConfig,
  ) {
    this.client = client as unknown as ClickHouseQueryClient;
  }

  async getCheckoutMetrics(query: ReleaseTelemetryQuery): Promise<MetricSnapshot[]> {
    const rows = await this.query<MetricRow>(
      `SELECT
         ResourceAttributes['service.version'] AS version,
         count() AS request_count,
         countIf(StatusCode = {errorStatus:String}) AS server_error_count,
         if(count() = 0, 0.0, countIf(StatusCode = {errorStatus:String}) / count()) AS error_rate,
         quantileTDigest(0.50)(Duration) / 1000000.0 AS p50_latency_ms,
         quantileTDigest(0.95)(Duration) / 1000000.0 AS p95_latency_ms,
         quantileTDigest(0.99)(Duration) / 1000000.0 AS p99_latency_ms
       FROM otel_traces
       WHERE ServiceName = {checkoutService:String}
         AND SpanName = 'checkout.request'
         AND SpanKind = {serverSpanKind:String}
         AND SpanAttributes['releaseguard.release_id'] = {releaseId:String}
         AND Timestamp >= toDateTime64({windowStart:String}, 9, 'UTC')
         AND Timestamp < toDateTime64({windowEnd:String}, 9, 'UTC')
       GROUP BY version`,
      query,
    );

    return rows.map(row => ({
      errorRate: asFiniteNumber(row.error_rate, 'error_rate'),
      p50LatencyMs: asFiniteNumber(row.p50_latency_ms, 'p50_latency_ms'),
      p95LatencyMs: asFiniteNumber(row.p95_latency_ms, 'p95_latency_ms'),
      p99LatencyMs: asFiniteNumber(row.p99_latency_ms, 'p99_latency_ms'),
      requestCount: asNonNegativeInteger(row.request_count, 'request_count'),
      serverErrorCount: asNonNegativeInteger(row.server_error_count, 'server_error_count'),
      version: nonEmptyString(row.version, 'version'),
    }));
  }

  async getTelemetryWatermark(query: ReleaseTelemetryQuery): Promise<Date | null> {
    const rows = await this.query<WatermarkRow>(
      `SELECT max(Timestamp) AS watermark
       FROM otel_traces
       WHERE ServiceName = {checkoutService:String}
         AND SpanName = 'checkout.request'
         AND SpanKind = {serverSpanKind:String}
         AND SpanAttributes['releaseguard.release_id'] = {releaseId:String}
         AND ResourceAttributes['service.version'] = {candidateVersion:String}
         AND Timestamp >= toDateTime64({windowStart:String}, 9, 'UTC')
         AND Timestamp < toDateTime64({windowEnd:String}, 9, 'UTC')`,
      query,
    );
    const value = rows[0]?.watermark;

    if (!value) {
      return null;
    }

    const parsed = new Date(value.endsWith('Z') ? value : `${value.replace(' ', 'T')}Z`);

    if (Number.isNaN(parsed.getTime())) {
      throw new TelemetryUnavailableError(
        new Error('ClickHouse returned an invalid telemetry watermark.'),
      );
    }

    return parsed;
  }

  async getCanonicalOperationCounts(query: ReleaseTelemetryQuery): Promise<OperationSummary[]> {
    const rows = await this.query<OperationRow>(
      `WITH checkout_traces AS (
         SELECT
           SpanAttributes['releaseguard.channel'] AS channel,
           uniqExact(TraceId) AS checkout_trace_count
         FROM otel_traces
         WHERE ServiceName = {checkoutService:String}
           AND SpanName = 'checkout.request'
           AND SpanKind = {serverSpanKind:String}
           AND SpanAttributes['releaseguard.release_id'] = {releaseId:String}
           AND Timestamp >= toDateTime64({windowStart:String}, 9, 'UTC')
           AND Timestamp < toDateTime64({windowEnd:String}, 9, 'UTC')
         GROUP BY channel
       )
       SELECT
         inventory.SpanAttributes['releaseguard.channel'] AS channel,
         inventory.SpanName AS operation,
         count() AS operation_count,
         checkout.checkout_trace_count AS checkout_trace_count
       FROM otel_traces AS inventory
       INNER JOIN checkout_traces AS checkout
         ON inventory.SpanAttributes['releaseguard.channel'] = checkout.channel
       WHERE inventory.ServiceName = {inventoryService:String}
         AND inventory.SpanName IN ('inventory.batch_lookup', 'inventory.single_lookup')
         AND inventory.SpanAttributes['releaseguard.release_id'] = {releaseId:String}
         AND inventory.Timestamp >= toDateTime64({windowStart:String}, 9, 'UTC')
         AND inventory.Timestamp < toDateTime64({windowEnd:String}, 9, 'UTC')
       GROUP BY channel, operation, checkout_trace_count`,
      query,
    );

    return rows.map(row => {
      const checkoutTraceCount = asNonNegativeInteger(
        row.checkout_trace_count,
        'checkout_trace_count',
      );
      const operationCount = asNonNegativeInteger(row.operation_count, 'operation_count');

      return {
        channel: nonEmptyString(row.channel, 'channel'),
        checkoutTraceCount,
        operation: nonEmptyString(row.operation, 'operation'),
        operationCount,
        operationsPerCheckout:
          checkoutTraceCount === 0 ? null : round(operationCount / checkoutTraceCount),
      };
    });
  }

  async getSlowOperations(query: ReleaseTelemetryQuery): Promise<SlowOperationSummary[]> {
    const rows = await this.query<SlowOperationRow>(
      `SELECT
         SpanName AS operation,
         count() AS span_count,
         quantileTDigest(0.95)(Duration) / 1000000.0 AS p95_latency_ms
       FROM otel_traces
       WHERE SpanAttributes['releaseguard.release_id'] = {releaseId:String}
         AND Timestamp >= toDateTime64({windowStart:String}, 9, 'UTC')
         AND Timestamp < toDateTime64({windowEnd:String}, 9, 'UTC')
       GROUP BY operation
       ORDER BY p95_latency_ms DESC
       LIMIT 10`,
      query,
    );

    return rows.map(row => ({
      operation: nonEmptyString(row.operation, 'operation'),
      p95LatencyMs: asFiniteNumber(row.p95_latency_ms, 'p95_latency_ms'),
      spanCount: asNonNegativeInteger(row.span_count, 'span_count'),
    }));
  }

  async getErrorSignatures(query: ReleaseTelemetryQuery): Promise<ErrorSignature[]> {
    const rows = await this.query<ErrorSignatureRow>(
      `SELECT
         LogAttributes['error.type'] AS error_class,
         LogAttributes['error.message_template'] AS message_template,
         LogAttributes['releaseguard.operation'] AS operation,
         count() AS occurrence_count,
         uniqExact(TraceId) AS trace_count
       FROM otel_logs
       WHERE LogAttributes['releaseguard.release_id'] = {releaseId:String}
         AND Timestamp >= toDateTime64({windowStart:String}, 9, 'UTC')
         AND Timestamp < toDateTime64({windowEnd:String}, 9, 'UTC')
       GROUP BY error_class, message_template, operation
       ORDER BY occurrence_count DESC
       LIMIT 20`,
      query,
    );

    return rows.map(row => ({
      errorClass: nonEmptyString(row.error_class, 'error_class'),
      messageTemplate: nonEmptyString(row.message_template, 'message_template'),
      occurrenceCount: asNonNegativeInteger(row.occurrence_count, 'occurrence_count'),
      operation: nonEmptyString(row.operation, 'operation'),
      traceCount: asNonNegativeInteger(row.trace_count, 'trace_count'),
    }));
  }

  private async query<Row>(sql: string, query: ReleaseTelemetryQuery): Promise<Row[]> {
    try {
      const result = await this.client.query({
        format: 'JSONEachRow',
        query: sql,
        query_params: {
          candidateVersion: query.candidateVersion,
          checkoutService: query.checkoutService,
          errorStatus: this.config.clickhouseErrorStatus,
          inventoryService: query.inventoryService,
          releaseId: query.releaseId,
          serverSpanKind: this.config.clickhouseServerSpanKind,
          windowEnd: formatClickHouseTimestamp(query.windowEnd),
          windowStart: formatClickHouseTimestamp(query.windowStart),
        },
      });

      const rows = await result.json();

      if (!Array.isArray(rows)) {
        throw new TelemetryUnavailableError(new Error('ClickHouse did not return a row array.'));
      }

      return rows as Row[];
    } catch (error) {
      if (error instanceof TelemetryUnavailableError) {
        throw error;
      }

      throw new TelemetryUnavailableError(error);
    }
  }
}

function formatClickHouseTimestamp(value: Date): string {
  if (Number.isNaN(value.getTime())) {
    throw new Error('Telemetry query windows must contain valid dates.');
  }

  return value.toISOString().replace('T', ' ').replace('Z', '');
}

function asFiniteNumber(value: number | string, field: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);

  if (!Number.isFinite(parsed)) {
    throw new TelemetryUnavailableError(new Error(`ClickHouse ${field} was not finite.`));
  }

  return parsed;
}

function asNonNegativeInteger(value: number | string, field: string): number {
  const parsed = asFiniteNumber(value, field);

  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new TelemetryUnavailableError(
      new Error(`ClickHouse ${field} was not non-negative integer.`),
    );
  }

  return parsed;
}

function nonEmptyString(value: string, field: string): string {
  if (value.trim().length === 0) {
    throw new TelemetryUnavailableError(new Error(`ClickHouse ${field} was empty.`));
  }

  return value;
}

function round(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}
