import { describe, expect, it } from 'vitest';
import type { TelemetryRepository } from '@releaseguard/domain';

import { BoundedMcpEvidenceClient, McpToolDeniedError } from './mcp-evidence.js';
import type { InvestigationContext, InvestigationStore } from './investigation.types.js';
import type { PostgreSqlRunbookRepository } from './runbook.repository.js';

const metricEvidenceId = '11111111-1111-4111-8111-111111111111';
const metadataEvidenceId = '22222222-2222-4222-8222-222222222222';

const context: InvestigationContext = {
  analysisRunId: '33333333-3333-4333-8333-333333333333',
  candidateVersion: 'v2.0.0',
  evidence: [
    { id: metricEvidenceId, payload: [{ version: 'v2.0.0' }], title: 'Metrics', type: 'METRIC' },
    {
      id: metadataEvidenceId,
      payload: { service: 'checkout' },
      title: 'Metadata',
      type: 'METADATA',
    },
  ],
  investigationReportId: '44444444-4444-4444-8444-444444444444',
  releaseId: '55555555-5555-4555-8555-555555555555',
  service: 'checkout',
  telemetry: {
    candidateVersion: 'v2.0.0',
    checkoutService: 'checkout-service',
    inventoryService: 'inventory-service',
    releaseId: '55555555-5555-4555-8555-555555555555',
    windowEnd: new Date('2026-08-16T12:05:00.000Z'),
    windowStart: new Date('2026-08-16T12:00:00.000Z'),
  },
};

function fakeStore(): { readonly calls: unknown[]; readonly store: InvestigationStore } {
  const calls: unknown[] = [];
  return {
    calls,
    store: {
      claim: async () => null,
      complete: async () => undefined,
      createOrGet: async () => ({ ...context, created: false, queueJobId: 'unused' }),
      markUnavailable: async () => undefined,
      recordEvidence: async (_context, evidence) => ({
        ...evidence,
        id: '66666666-6666-4666-8666-666666666666',
      }),
      recordToolCall: async (...args) => {
        calls.push(args);
      },
    },
  };
}

const telemetry: TelemetryRepository = {
  getCanonicalOperationCounts: async () => [],
  getCheckoutMetrics: async () => [],
  getErrorSignatures: async () => [],
  getSlowOperations: async () => [],
  getTelemetryWatermark: async () => null,
};

const runbooks = {
  search: async () => [
    {
      chunkId: '77777777-7777-4777-8777-777777777777',
      contentHash: 'reviewed-chunk-hash',
      documentId: '88888888-8888-4888-8888-888888888888',
      documentVersion: 'reviewed-document-hash',
      excerpt: 'Reference material only.',
      score: 0.5,
      sourceId: 'checkout-inventory-latency',
      title: 'Checkout inventory latency investigation',
    },
  ],
} as unknown as PostgreSqlRunbookRepository;

describe('BoundedMcpEvidenceClient', () => {
  it('exposes only the allow-listed evidence tools through a real MCP client/server pair', async () => {
    const fixture = fakeStore();
    const client = await BoundedMcpEvidenceClient.create(
      context,
      fixture.store,
      telemetry,
      runbooks,
      2,
      4_000,
    );

    await expect(client.listToolNames()).resolves.toEqual([
      'get_release_metrics',
      'get_canonical_operation_counts',
      'get_slow_operations',
      'get_error_signatures',
      'get_release_metadata',
      'search_approved_runbooks',
    ]);
    await expect(client.call('get_release_metrics')).resolves.toMatchObject({
      evidenceIds: [metricEvidenceId],
    });
    await expect(client.call('search_approved_runbooks')).resolves.toMatchObject({
      evidenceIds: [],
      runbookChunkIds: ['77777777-7777-4777-8777-777777777777'],
    });
    await expect(client.call('not-allowed')).rejects.toBeInstanceOf(McpToolDeniedError);
    expect(fixture.calls).toHaveLength(2);
    await client.close();
  });

  it('records and denies calls beyond the configured bound', async () => {
    const fixture = fakeStore();
    const client = await BoundedMcpEvidenceClient.create(
      context,
      fixture.store,
      telemetry,
      runbooks,
      1,
      4_000,
    );

    await client.call('get_release_metrics');
    await expect(client.call('get_release_metadata')).rejects.toBeInstanceOf(McpToolDeniedError);
    expect(fixture.calls).toHaveLength(2);
    await client.close();
  });
});
