import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { parseApprovedRunbook } from '../packages/domain/dist/runbook.js';
import { PrismaDatabase } from '../packages/persistence/dist/index.js';

const corpusDirectory = resolve('knowledge/runbooks');
const databaseUrl =
  process.env.DATABASE_URL ??
  'postgresql://releaseguard:local-development-password@localhost:5432/releaseguard?schema=public';
const entries = (await readdir(corpusDirectory)).filter(entry => entry.endsWith('.md')).sort();

if (entries.length === 0) {
  throw new Error('No reviewed Markdown runbooks found.');
}

const runbooks = await Promise.all(
  entries.map(async entry =>
    parseApprovedRunbook(await readFile(resolve(corpusDirectory, entry), 'utf8')),
  ),
);
const ids = runbooks.map(runbook => runbook.sourceId);
if (new Set(ids).size !== ids.length) {
  throw new Error('Runbook source IDs must be unique across the committed corpus.');
}

const database = new PrismaDatabase(databaseUrl);
await database.connect();
try {
  const manifest = [];
  for (const runbook of runbooks) {
    const document = await database.client.knowledgeDocument.upsert({
      where: {
        sourceId_contentHash: { contentHash: runbook.contentHash, sourceId: runbook.sourceId },
      },
      create: {
        contentHash: runbook.contentHash,
        lastReviewed: new Date(`${runbook.lastReviewed}T00:00:00.000Z`),
        owner: runbook.owner,
        service: runbook.service,
        sourceId: runbook.sourceId,
        tags: runbook.tags,
        title: runbook.title,
      },
      update: {},
    });

    for (const chunk of runbook.chunks) {
      await database.client.knowledgeChunk.upsert({
        where: { documentId_ordinal: { documentId: document.id, ordinal: chunk.ordinal } },
        create: {
          content: chunk.content,
          contentHash: chunk.contentHash,
          documentId: document.id,
          heading: chunk.heading,
          ordinal: chunk.ordinal,
        },
        update: {},
      });
    }
    manifest.push({
      chunks: runbook.chunks.length,
      contentHash: runbook.contentHash,
      sourceId: runbook.sourceId,
    });
  }
  console.log(JSON.stringify({ corpus: manifest }, null, 2));
} finally {
  await database.disconnect();
}
