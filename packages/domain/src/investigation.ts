export const investigationConfidenceLevels = ['LOW', 'MEDIUM', 'HIGH'] as const;
export type InvestigationConfidence = (typeof investigationConfidenceLevels)[number];

export interface InvestigationClaim {
  readonly text: string;
  readonly confidence: InvestigationConfidence;
  readonly evidenceIds: readonly string[];
}

export interface InvestigationReportDraft {
  readonly summary: string;
  readonly probableCause: string;
  readonly confidence: InvestigationConfidence;
  readonly claims: readonly InvestigationClaim[];
  /** Reader guidance only; never mapped to an orchestration command. */
  readonly recommendedAction: string;
  /** Approved reference material only; never live-system evidence. */
  readonly runbookChunkIds?: readonly string[] | undefined;
}

export class InvalidInvestigationReportError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidInvestigationReportError';
  }
}

/**
 * Validates the small provider-neutral response surface before persistence.
 * Citation ownership is checked separately against the active analysis run.
 */
export function parseInvestigationReport(value: unknown): InvestigationReportDraft {
  if (!isObject(value)) {
    throw new InvalidInvestigationReportError('Investigation output must be an object.');
  }

  assertAllowedFields(
    value,
    ['summary', 'probableCause', 'confidence', 'claims', 'recommendedAction', 'runbookChunkIds'],
    'report',
  );

  const summary = boundedText(value.summary, 'summary', 2_000);
  const probableCause = boundedText(value.probableCause, 'probableCause', 1_000);
  const recommendedAction = boundedText(value.recommendedAction, 'recommendedAction', 1_000);
  const confidence = parseConfidence(value.confidence, 'confidence');
  const runbookChunkIds = parseOptionalRunbookChunkIds(value.runbookChunkIds);

  if (!Array.isArray(value.claims) || value.claims.length === 0 || value.claims.length > 8) {
    throw new InvalidInvestigationReportError('claims must contain between one and eight items.');
  }

  const claims = value.claims.map((claim, index) => parseClaim(claim, index));

  return {
    ...(runbookChunkIds ? { runbookChunkIds } : {}),
    claims,
    confidence,
    probableCause,
    recommendedAction,
    summary,
  };
}

function parseClaim(value: unknown, index: number): InvestigationClaim {
  if (!isObject(value)) {
    throw new InvalidInvestigationReportError(`claims[${index}] must be an object.`);
  }
  assertAllowedFields(value, ['text', 'confidence', 'evidenceIds'], `claims[${index}]`);

  if (
    !Array.isArray(value.evidenceIds) ||
    value.evidenceIds.length === 0 ||
    value.evidenceIds.length > 8
  ) {
    throw new InvalidInvestigationReportError(
      `claims[${index}].evidenceIds must contain between one and eight IDs.`,
    );
  }

  const evidenceIds = value.evidenceIds.map((candidate, evidenceIndex) => {
    if (typeof candidate !== 'string' || !uuidPattern.test(candidate)) {
      throw new InvalidInvestigationReportError(
        `claims[${index}].evidenceIds[${evidenceIndex}] must be a UUID.`,
      );
    }

    return candidate;
  });

  if (new Set(evidenceIds).size !== evidenceIds.length) {
    throw new InvalidInvestigationReportError(`claims[${index}] has duplicate evidence IDs.`);
  }

  return {
    confidence: parseConfidence(value.confidence, `claims[${index}].confidence`),
    evidenceIds,
    text: boundedText(value.text, `claims[${index}].text`, 1_000),
  };
}

function parseConfidence(value: unknown, field: string): InvestigationConfidence {
  if (
    typeof value !== 'string' ||
    !investigationConfidenceLevels.includes(value as InvestigationConfidence)
  ) {
    throw new InvalidInvestigationReportError(`${field} must be LOW, MEDIUM, or HIGH.`);
  }

  return value as InvestigationConfidence;
}

function parseOptionalRunbookChunkIds(value: unknown): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!Array.isArray(value) || value.length > 3) {
    throw new InvalidInvestigationReportError('runbookChunkIds must contain at most three IDs.');
  }

  const ids = value.map((candidate, index) => {
    if (typeof candidate !== 'string' || !uuidPattern.test(candidate)) {
      throw new InvalidInvestigationReportError(`runbookChunkIds[${index}] must be a UUID.`);
    }

    return candidate;
  });

  if (new Set(ids).size !== ids.length) {
    throw new InvalidInvestigationReportError('runbookChunkIds cannot contain duplicates.');
  }

  return ids;
}

function boundedText(value: unknown, field: string, maximum: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    throw new InvalidInvestigationReportError(
      `${field} must be non-empty and at most ${maximum} characters.`,
    );
  }

  return value.trim();
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertAllowedFields(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  label: string,
): void {
  const unexpected = Object.keys(value).find(key => !allowed.includes(key));
  if (unexpected) {
    throw new InvalidInvestigationReportError(`${label} contains unsupported field ${unexpected}.`);
  }
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
