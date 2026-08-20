import { createHash } from 'node:crypto';

export * from './policy.js';
export * from './queue.js';
export * from './telemetry.js';
export * from './deployment.js';
export * from './investigation.js';
export * from './runbook.js';

export const packageName = '@releaseguard/domain';

/**
 * The only statuses a release may persist. Keep this list aligned with the
 * Prisma enum; the migration is the database-level counterpart to this
 * domain contract.
 */
export const releaseStatuses = [
  'CREATED',
  'CANARY_DEPLOYING',
  'WARMING_UP',
  'COLLECTING',
  'ANALYSIS_QUEUED',
  'ANALYZING',
  'REPORT_READY',
  'AWAITING_APPROVAL',
  'PROMOTING',
  'PROMOTED',
  'ROLLING_BACK',
  'ROLLED_BACK',
  'FAILED',
] as const;

export type ReleaseStatus = (typeof releaseStatuses)[number];

export const terminalReleaseStatuses = new Set<ReleaseStatus>([
  'PROMOTED',
  'ROLLED_BACK',
  'FAILED',
]);

/** JSON that can safely be kept as a policy snapshot. */
export type JsonValue =
  | boolean
  | number
  | string
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface CreateReleaseCommand {
  readonly service: string;
  readonly baselineVersion: string;
  readonly candidateVersion: string;
  readonly baselineImageDigest: string;
  readonly candidateImageDigest: string;
  readonly commitSha: string;
  readonly deploymentGeneration: number;
  readonly canaryPercentage: number;
  readonly analysisWindowSeconds: number;
  readonly policyVersion: string;
  readonly policySnapshot: JsonValue;
  readonly changeSummary: string;
  // Zod represents a missing optional HTTP field as `undefined`; retaining it
  // explicitly keeps this boundary sound under exactOptionalPropertyTypes.
  readonly scenario?: 'good' | 'warning' | 'bad' | undefined;
  readonly jenkinsBuildNumber: string;
  readonly jenkinsBuildUrl: string;
}

export class InvalidReleaseTransitionError extends Error {
  public constructor(
    readonly current: ReleaseStatus,
    readonly next: ReleaseStatus,
  ) {
    super(`Release cannot transition from ${current} to ${next}.`);
    this.name = 'InvalidReleaseTransitionError';
  }
}

const forwardTransitions: Readonly<Record<ReleaseStatus, readonly ReleaseStatus[]>> = {
  CREATED: ['CANARY_DEPLOYING'],
  CANARY_DEPLOYING: ['WARMING_UP'],
  WARMING_UP: ['COLLECTING'],
  COLLECTING: ['ANALYSIS_QUEUED'],
  ANALYSIS_QUEUED: ['ANALYZING'],
  ANALYZING: ['REPORT_READY'],
  REPORT_READY: ['PROMOTING', 'AWAITING_APPROVAL', 'ROLLING_BACK'],
  AWAITING_APPROVAL: ['PROMOTING', 'ROLLING_BACK'],
  PROMOTING: ['PROMOTED'],
  PROMOTED: [],
  ROLLING_BACK: ['ROLLED_BACK'],
  ROLLED_BACK: [],
  FAILED: [],
};

/**
 * Every non-terminal workflow state may fail or enter the emergency rollback
 * path. Terminal states are immutable: a new release, never a state mutation,
 * represents a retry.
 */
export function canTransitionRelease(current: ReleaseStatus, next: ReleaseStatus): boolean {
  if (terminalReleaseStatuses.has(current)) {
    return false;
  }

  return next === 'FAILED' || next === 'ROLLING_BACK' || forwardTransitions[current].includes(next);
}

export function assertReleaseTransition(current: ReleaseStatus, next: ReleaseStatus): void {
  if (!canTransitionRelease(current, next)) {
    throw new InvalidReleaseTransitionError(current, next);
  }
}

/**
 * Produces a deterministic request identity that is independent of object-key
 * insertion order. It protects idempotency keys from accidentally replaying a
 * materially different release command.
 */
export function fingerprintReleaseCommand(command: CreateReleaseCommand): string {
  return createHash('sha256').update(stableStringify(command)).digest('hex');
}

function stableStringify(value: JsonValue | CreateReleaseCommand): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map(item => stableStringify(item)).join(',')}]`;
  }

  const object = value as Readonly<Record<string, JsonValue | undefined>>;
  return `{${Object.keys(object)
    .sort()
    .map(key => `${JSON.stringify(key)}:${stableStringify(object[key] ?? null)}`)
    .join(',')}}`;
}
