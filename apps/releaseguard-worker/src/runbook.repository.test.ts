import { describe, expect, it } from 'vitest';
import type { PrismaDatabase } from '@releaseguard/persistence';

import { PostgreSqlRunbookRepository, RunbookSearchDeniedError } from './runbook.repository.js';

describe('PostgreSqlRunbookRepository', () => {
  it('uses bounded parameterized full-text retrieval and normalizes scores', async () => {
    const calls: unknown[] = [];
    const database = {
      client: {
        $queryRaw: async (query: unknown) => {
          calls.push(query);
          return [
            {
              chunkId: '11111111-1111-4111-8111-111111111111',
              contentHash: 'chunk-hash',
              documentId: '22222222-2222-4222-8222-222222222222',
              documentVersion: 'document-hash',
              excerpt: 'Inspect inventory latency.',
              score: '0.42',
              sourceId: 'checkout-inventory-latency',
              title: 'Checkout inventory latency investigation',
            },
          ];
        },
      },
    } as unknown as PrismaDatabase;
    const repository = new PostgreSqlRunbookRepository(database);

    await expect(
      repository.search('checkout-service', ['inventory', 'latency']),
    ).resolves.toMatchObject([{ score: 0.42, sourceId: 'checkout-inventory-latency' }]);
    expect(calls).toHaveLength(1);
  });

  it('rejects an invalid cross-service scope before it queries PostgreSQL', async () => {
    const database = { client: { $queryRaw: async () => [] } } as unknown as PrismaDatabase;
    const repository = new PostgreSqlRunbookRepository(database);

    await expect(
      repository.search('checkout-service; drop table', ['latency']),
    ).rejects.toBeInstanceOf(RunbookSearchDeniedError);
  });
});
