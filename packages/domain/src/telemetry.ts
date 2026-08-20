import type { MetricSnapshot } from './policy.js';

/** Closed-open telemetry window and immutable release identity for every query. */
export interface ReleaseTelemetryQuery {
  readonly candidateVersion: string;
  readonly checkoutService: string;
  readonly inventoryService: string;
  readonly releaseId: string;
  readonly windowEnd: Date;
  readonly windowStart: Date;
}

export interface OperationSummary {
  readonly channel: string;
  readonly checkoutTraceCount: number;
  readonly operation: string;
  readonly operationCount: number;
  readonly operationsPerCheckout: number | null;
}

export interface SlowOperationSummary {
  readonly operation: string;
  readonly p95LatencyMs: number;
  readonly spanCount: number;
}

export interface ErrorSignature {
  readonly errorClass: string;
  readonly messageTemplate: string;
  readonly occurrenceCount: number;
  readonly operation: string;
  readonly traceCount: number;
}

/** Infrastructure boundary; no consumer gets raw ClickHouse rows or SQL. */
export interface TelemetryRepository {
  getCanonicalOperationCounts(query: ReleaseTelemetryQuery): Promise<OperationSummary[]>;
  getCheckoutMetrics(query: ReleaseTelemetryQuery): Promise<MetricSnapshot[]>;
  getErrorSignatures(query: ReleaseTelemetryQuery): Promise<ErrorSignature[]>;
  getSlowOperations(query: ReleaseTelemetryQuery): Promise<SlowOperationSummary[]>;
  getTelemetryWatermark(query: ReleaseTelemetryQuery): Promise<Date | null>;
}
