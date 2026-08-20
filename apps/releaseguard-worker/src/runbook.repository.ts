import { Prisma, type PrismaDatabase } from '@releaseguard/persistence';

export interface RunbookHit {
  readonly chunkId: string;
  readonly contentHash: string;
  readonly documentId: string;
  readonly documentVersion: string;
  readonly excerpt: string;
  readonly score: number;
  readonly sourceId: string;
  readonly title: string;
}

export class RunbookSearchDeniedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'RunbookSearchDeniedError';
  }
}

/** PostgreSQL full-text retrieval over the small, reviewed runbook corpus. */
export class PostgreSqlRunbookRepository {
  public constructor(private readonly database: PrismaDatabase) {}

  async search(service: string, queryTerms: readonly string[]): Promise<readonly RunbookHit[]> {
    if (!/^[a-z][a-z0-9-]{1,79}$/u.test(service)) {
      throw new RunbookSearchDeniedError('Runbook service scope is invalid.');
    }

    const query = normalizeQuery(queryTerms);
    if (!query) {
      return [];
    }

    const rows = await this.database.client.$queryRaw<readonly SearchRow[]>(Prisma.sql`
      SELECT
        chunks.id AS "chunkId",
        chunks.content_hash AS "contentHash",
        documents.id AS "documentId",
        documents.content_hash AS "documentVersion",
        documents.source_id AS "sourceId",
        left(chunks.content, 900) AS "excerpt",
        ts_rank_cd(
          to_tsvector('english', documents.title || ' ' || chunks.heading || ' ' || chunks.content),
          websearch_to_tsquery('english', ${query})
        ) AS "score",
        documents.title AS "title"
      FROM knowledge_chunks AS chunks
      INNER JOIN knowledge_documents AS documents ON documents.id = chunks.document_id
      WHERE documents.service = ${service}
        AND to_tsvector('english', documents.title || ' ' || chunks.heading || ' ' || chunks.content)
          @@ websearch_to_tsquery('english', ${query})
      ORDER BY "score" DESC, chunks.id ASC
      LIMIT 3
    `);

    return rows.map(row => ({
      ...row,
      score: Number(row.score),
    }));
  }
}

interface SearchRow {
  readonly chunkId: string;
  readonly contentHash: string;
  readonly documentId: string;
  readonly documentVersion: string;
  readonly excerpt: string;
  readonly score: number | string;
  readonly sourceId: string;
  readonly title: string;
}

function normalizeQuery(terms: readonly string[]): string {
  const normalized = terms
    .map(term =>
      term
        .toLowerCase()
        .replace(/[^a-z0-9-]/gu, ' ')
        .trim(),
    )
    .flatMap(term => term.split(/\s+/u))
    .filter(term => term.length >= 3 && term.length <= 48)
    .filter((term, index, values) => values.indexOf(term) === index)
    .slice(0, 12);

  return normalized.join(' ');
}
