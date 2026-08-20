import { PrismaDatabase } from '../packages/persistence/dist/index.js';
import { PostgreSqlRunbookRepository } from '../apps/releaseguard-worker/dist/runbook.repository.js';

const databaseUrl =
  process.env.DATABASE_URL ??
  'postgresql://releaseguard:local-development-password@localhost:5432/releaseguard?schema=public';
const cases = [
  {
    expected: 'checkout-inventory-latency',
    query: ['inventory', 'latency'],
    service: 'checkout-service',
  },
  {
    expected: 'checkout-error-signatures',
    query: ['error', 'checkout'],
    service: 'checkout-service',
  },
  {
    expected: 'checkout-safe-rollback',
    query: ['rollback', 'policy'],
    service: 'checkout-service',
  },
];
const database = new PrismaDatabase(databaseUrl);
await database.connect();
try {
  const results = [];
  for (const testCase of cases) {
    const hits = await new PostgreSqlRunbookRepository(database).search(
      testCase.service,
      testCase.query,
    );
    const found = hits.some(hit => hit.sourceId === testCase.expected);
    results.push({
      expected: testCase.expected,
      found,
      hitCount: hits.length,
      query: testCase.query,
    });
  }
  const passed = results.filter(result => result.found).length;
  console.log(
    JSON.stringify(
      {
        evaluatedAt: new Date().toISOString(),
        passed,
        recallAt3: passed / results.length,
        results,
      },
      null,
      2,
    ),
  );
  if (passed !== results.length) process.exitCode = 1;
} finally {
  await database.disconnect();
}
