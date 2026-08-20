import { describe, expect, it } from 'vitest';

import {
  ClickHouseTelemetryRepository,
  type ClickHouseQueryClient,
} from './telemetry.repository.js';
import type { WorkerConfig } from './runtime-config.js';

const config: WorkerConfig = {
  aiApiKey: undefined,
  aiModel: undefined,
  aiProvider: 'disabled',
  analysisClaimTtlSeconds: 120,
  clickhouseDatabase: 'observability',
  clickhouseErrorStatus: 'Error',
  clickhousePassword: 'local-development-password',
  clickhouseServerSpanKind: 'Server',
  clickhouseUrl: 'http://localhost:8123/',
  clickhouseUsername: 'releaseguard',
  databaseUrl: 'postgresql://releaseguard:password@localhost:5432/releaseguard',
  investigationMaximumResultBytes: 16_000,
  investigationMaximumToolCalls: 5,
  redisUrl: 'redis://localhost:6379',
  workerConcurrency: 2,
};

describe('ClickHouseTelemetryRepository', () => {
  it('uses parameterized closed-open windows and converts nanoseconds to milliseconds', async () => {
    const calls: Array<{ query: string; queryParams: Record<string, string> }> = [];
    const client: ClickHouseQueryClient = {
      query: async options => {
        calls.push({ query: options.query, queryParams: options.query_params });
        return {
          json: async () => [
            {
              error_rate: '0.01',
              p50_latency_ms: '25.5',
              p95_latency_ms: '101.25',
              p99_latency_ms: '230',
              request_count: '100',
              server_error_count: '1',
              version: 'v2.0.0',
            },
          ],
        };
      },
    };
    const repository = new ClickHouseTelemetryRepository(client, config);

    const result = await repository.getCheckoutMetrics({
      candidateVersion: 'v2.0.0',
      checkoutService: 'checkout-service',
      inventoryService: 'inventory-service',
      releaseId: '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2',
      windowEnd: new Date('2026-08-16T12:05:00.000Z'),
      windowStart: new Date('2026-08-16T12:00:00.000Z'),
    });

    expect(result).toEqual([
      expect.objectContaining({ p95LatencyMs: 101.25, requestCount: 100, version: 'v2.0.0' }),
    ]);
    expect(calls[0]?.query).toContain("Timestamp >= toDateTime64({windowStart:String}, 9, 'UTC')");
    expect(calls[0]?.query).toContain("Timestamp < toDateTime64({windowEnd:String}, 9, 'UTC')");
    expect(calls[0]?.queryParams).toMatchObject({
      releaseId: '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2',
      windowEnd: '2026-08-16 12:05:00.000',
      windowStart: '2026-08-16 12:00:00.000',
    });
  });

  it('keeps evidence queries parameterized and normalizes their aggregate rows', async () => {
    const calls: Array<{ query: string; queryParams: Record<string, string> }> = [];
    const client: ClickHouseQueryClient = {
      query: async options => {
        calls.push({ query: options.query, queryParams: options.query_params });

        if (options.query.includes('checkout_traces AS')) {
          return {
            json: async () => [
              {
                channel: 'canary',
                checkout_trace_count: '4',
                operation: 'inventory.single_lookup',
                operation_count: '12',
              },
            ],
          };
        }

        if (options.query.includes('FROM otel_logs')) {
          return {
            json: async () => [
              {
                error_class: 'InventoryUnavailableError',
                message_template: 'inventory_unavailable',
                occurrence_count: '3',
                operation: 'inventory.single_lookup',
                trace_count: '2',
              },
            ],
          };
        }

        return {
          json: async () => [
            {
              operation: 'inventory.single_lookup',
              p95_latency_ms: '220.25',
              span_count: '12',
            },
          ],
        };
      },
    };
    const repository = new ClickHouseTelemetryRepository(client, config);
    const injectionLikeReleaseId = "release-id' OR 1=1 --";
    const query = {
      candidateVersion: 'v2.0.0',
      checkoutService: 'checkout-service',
      inventoryService: 'inventory-service',
      releaseId: injectionLikeReleaseId,
      windowEnd: new Date('2026-08-16T12:05:00.000Z'),
      windowStart: new Date('2026-08-16T12:00:00.000Z'),
    };

    await expect(repository.getCanonicalOperationCounts(query)).resolves.toEqual([
      expect.objectContaining({
        checkoutTraceCount: 4,
        operationCount: 12,
        operationsPerCheckout: 3,
      }),
    ]);
    await expect(repository.getSlowOperations(query)).resolves.toEqual([
      expect.objectContaining({ p95LatencyMs: 220.25, spanCount: 12 }),
    ]);
    await expect(repository.getErrorSignatures(query)).resolves.toEqual([
      expect.objectContaining({
        errorClass: 'InventoryUnavailableError',
        messageTemplate: 'inventory_unavailable',
        occurrenceCount: 3,
        traceCount: 2,
      }),
    ]);

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.query).not.toContain(injectionLikeReleaseId);
      expect(call.query).not.toContain('Body');
      expect(call.queryParams.releaseId).toBe(injectionLikeReleaseId);
      expect(call.query).toContain("Timestamp >= toDateTime64({windowStart:String}, 9, 'UTC')");
      expect(call.query).toContain("Timestamp < toDateTime64({windowEnd:String}, 9, 'UTC')");
    }
  });

  it('parses the candidate watermark emitted without a trailing UTC marker', async () => {
    const client: ClickHouseQueryClient = {
      query: async () => ({ json: async () => [{ watermark: '2026-08-16 12:04:56.123' }] }),
    };
    const repository = new ClickHouseTelemetryRepository(client, config);

    await expect(
      repository.getTelemetryWatermark({
        candidateVersion: 'v2.0.0',
        checkoutService: 'checkout-service',
        inventoryService: 'inventory-service',
        releaseId: '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2',
        windowEnd: new Date('2026-08-16T12:05:00.000Z'),
        windowStart: new Date('2026-08-16T12:00:00.000Z'),
      }),
    ).resolves.toEqual(new Date('2026-08-16T12:04:56.123Z'));
  });
});
