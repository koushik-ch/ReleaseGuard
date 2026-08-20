import { describe, expect, it } from 'vitest';
import { Prisma, type PrismaDatabase } from '@releaseguard/persistence';

import { AnalysisRequestStore } from './analysis-request.store.js';

const releaseId = '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2';
const queueJobId = `analysis-${releaseId}-1`;

describe('AnalysisRequestStore', () => {
  it('retries a unique-key race and converges on the durable analysis run', async () => {
    const concurrentRun = { id: '29ee301d-dcfa-47a8-91c6-a1589f394c89', queueJobId };
    let transactionAttempts = 0;
    const transaction = {
      analysisRun: {
        findUnique: async () => concurrentRun,
      },
    };
    const database = {
      client: {
        $transaction: async <Result>(
          work: (client: typeof transaction) => Promise<Result>,
        ): Promise<Result> => {
          transactionAttempts += 1;

          if (transactionAttempts === 1) {
            throw new Prisma.PrismaClientKnownRequestError('unique constraint race', {
              clientVersion: 'test',
              code: 'P2002',
            });
          }

          return work(transaction);
        },
      },
    } as unknown as PrismaDatabase;
    const store = new AnalysisRequestStore(database);

    await expect(store.createOrGet(releaseId)).resolves.toEqual({
      analysisRunId: concurrentRun.id,
      created: false,
      queueJobId,
      releaseId,
    });
    expect(transactionAttempts).toBe(2);
  });
});
