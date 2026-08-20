import { createHash } from 'node:crypto';

export interface ApprovedRunbookChunk {
  readonly content: string;
  readonly contentHash: string;
  readonly heading: string;
  readonly ordinal: number;
}

export interface ApprovedRunbook {
  readonly chunks: readonly ApprovedRunbookChunk[];
  readonly contentHash: string;
  readonly lastReviewed: string;
  readonly owner: string;
  readonly service: string;
  readonly sourceId: string;
  readonly tags: readonly string[];
  readonly title: string;
}

export class InvalidRunbookError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidRunbookError';
  }
}

/** Parses a small, deliberately non-generic reviewed-Markdown corpus format. */
export function parseApprovedRunbook(source: string): ApprovedRunbook {
  const normalized = source.replace(/\r\n?/gu, '\n').trim();
  if (normalized.length === 0 || normalized.length > 12_000) {
    throw new InvalidRunbookError(
      'Runbook must contain between 1 and 12,000 normalized characters.',
    );
  }

  const match = /^---\n([\s\S]+?)\n---\n([\s\S]+)$/u.exec(normalized);
  if (!match) {
    throw new InvalidRunbookError('Runbook must have front matter followed by Markdown content.');
  }

  const fields = parseFrontMatter(match[1]!);
  const sourceId = requiredIdentifier(fields.id, 'id');
  const title = requiredText(fields.title, 'title', 120);
  const service = requiredIdentifier(fields.service, 'service');
  const owner = requiredIdentifier(fields.owner, 'owner');
  const lastReviewed = requiredDate(fields.last_reviewed, 'last_reviewed');
  const tags = parseTags(fields.tags);
  const content = match[2]!.trim();
  const chunks = chunkMarkdown(content);

  return {
    chunks,
    contentHash: hash(normalized),
    lastReviewed,
    owner,
    service,
    sourceId,
    tags,
    title,
  };
}

function parseFrontMatter(value: string): Readonly<Record<string, string>> {
  const fields: Record<string, string> = {};
  for (const line of value.split('\n')) {
    const match = /^([a-z_]+):\s*(.+)$/u.exec(line.trim());
    const key = match?.[1];
    const fieldValue = match?.[2];
    if (!key || !fieldValue || fields[key] !== undefined) {
      throw new InvalidRunbookError('Front matter contains an invalid or duplicate field.');
    }
    fields[key] = fieldValue.trim();
  }

  const allowed = new Set(['id', 'title', 'service', 'tags', 'last_reviewed', 'owner']);
  if (
    Object.keys(fields).some(key => !allowed.has(key)) ||
    Object.keys(fields).length !== allowed.size
  ) {
    throw new InvalidRunbookError('Front matter must contain exactly the approved fields.');
  }

  return fields;
}

function chunkMarkdown(content: string): readonly ApprovedRunbookChunk[] {
  const sections = content.split(/(?=^#{1,2}\s+)/mu);
  const chunks: ApprovedRunbookChunk[] = [];

  for (const section of sections) {
    const trimmed = section.trim();
    if (!trimmed) continue;
    const [headingLine, ...body] = trimmed.split('\n');
    const heading = headingLine?.replace(/^#{1,2}\s+/u, '').trim() ?? '';
    const text = body.join('\n').trim();
    if (!heading || !text) {
      throw new InvalidRunbookError('Each runbook section needs a heading and reviewed content.');
    }
    if (text.length > 2_000) {
      throw new InvalidRunbookError(`Runbook section ${heading} exceeds the 2,000 character cap.`);
    }
    const ordinal = chunks.length;
    chunks.push({ content: text, contentHash: hash(`${heading}\n${text}`), heading, ordinal });
  }

  if (chunks.length === 0 || chunks.length > 12) {
    throw new InvalidRunbookError('Runbook must produce between one and twelve bounded sections.');
  }

  return chunks;
}

function requiredIdentifier(value: string | undefined, name: string): string {
  if (!value || !/^[a-z][a-z0-9-]{1,79}$/u.test(value)) {
    throw new InvalidRunbookError(`${name} must be a lowercase hyphenated identifier.`);
  }
  return value;
}

function requiredText(value: string | undefined, name: string, maximum: number): string {
  if (!value || value.length > maximum || value.trim().length === 0) {
    throw new InvalidRunbookError(`${name} must be non-empty and at most ${maximum} characters.`);
  }
  return value.trim();
}

function requiredDate(value: string | undefined, name: string): string {
  if (
    !value ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(value) ||
    Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  ) {
    throw new InvalidRunbookError(`${name} must be an ISO calendar date.`);
  }
  return value;
}

function parseTags(value: string | undefined): readonly string[] {
  const match = value ? /^\[([a-z0-9-]+(?:,\s*[a-z0-9-]+)*)\]$/u.exec(value) : null;
  if (!match) {
    throw new InvalidRunbookError('tags must be a non-empty bracketed list of identifiers.');
  }
  const tags = match[1]!.split(',').map(item => item.trim());
  if (tags.length > 8 || new Set(tags).size !== tags.length) {
    throw new InvalidRunbookError('tags must contain at most eight unique values.');
  }
  return tags;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
