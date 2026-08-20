import { randomUUID } from 'node:crypto';

import {
  assertReleaseTransition,
  assertDeploymentConfirmation,
  fingerprintReleaseCommand,
  InvalidDeploymentConfirmationError,
  terminalReleaseStatuses,
  type CreateReleaseCommand,
  type DeploymentAction,
  type DeploymentConfirmation,
  type JsonValue,
  type ReleaseStatus,
} from '@releaseguard/domain';
import {
  DeploymentAction as PrismaDeploymentAction,
  Prisma,
  ReleaseScenario,
  type DeploymentEvent,
  type Release,
  type ReleaseLease,
} from '@releaseguard/persistence';
import type { PrismaDatabase } from './prisma-database.js';
import type { ApiConfig } from './runtime-config.js';

const CREATE_RELEASE_OPERATION = 'create-release';
const serializableRetryCodes = new Set(['P2002', 'P2034']);

export interface ReleaseRecord {
  readonly analysisWindowSeconds: number;
  readonly baselineImageDigest: string;
  readonly baselineVersion: string;
  readonly candidateImageDigest: string;
  readonly candidateVersion: string;
  readonly canaryPercentage: number;
  readonly changeSummary: string;
  readonly commitSha: string;
  readonly completedAt: Date | null;
  readonly createdAt: Date;
  readonly deploymentGeneration: number;
  readonly id: string;
  readonly jenkinsBuildNumber: string;
  readonly jenkinsBuildUrl: string;
  readonly observationEndedAt: Date | null;
  readonly observationStartedAt: Date | null;
  readonly policySnapshot: unknown;
  readonly policyVersion: string;
  readonly scenario: 'good' | 'warning' | 'bad' | null;
  readonly service: string;
  readonly status: ReleaseStatus;
  readonly updatedAt: Date;
}

export interface ReleaseLeaseRecord {
  readonly expiresAt: Date;
  readonly releaseId: string;
  readonly service: string;
  /** Secret capability; send only over the authenticated control-plane API. */
  readonly token: string;
}

export interface CreateReleaseResult {
  readonly created: boolean;
  readonly lease: ReleaseLeaseRecord | null;
  readonly release: ReleaseRecord;
}

export interface DeploymentEventRecord {
  readonly action: DeploymentAction;
  readonly candidateVersion: string;
  readonly confirmedGeneration: number;
  readonly createdAt: Date;
  readonly expectedGeneration: number;
  readonly id: string;
  readonly releaseId: string;
  readonly stablePercentage: number;
  readonly canaryPercentage: number;
}

export interface DeploymentConfirmationResult {
  readonly created: boolean;
  readonly event: DeploymentEventRecord;
  readonly release: ReleaseRecord;
}

export interface AnalysisReportRecord {
  readonly analysisRun: {
    readonly completedAt: Date | null;
    readonly id: string;
    readonly status: 'COMPLETED' | 'FAILED' | 'QUEUED' | 'RUNNING';
    readonly telemetryWatermark: Date | null;
    readonly windowEnd: Date;
    readonly windowStart: Date;
  };
  readonly decision: {
    readonly createdAt: Date;
    readonly policyVersion: string;
    readonly reasons: unknown;
    readonly riskScore: number;
    readonly verdict: 'HOLD' | 'INSUFFICIENT_DATA' | 'PROMOTE' | 'ROLLBACK';
  };
  /** Non-authoritative enrichment; it never changes the deterministic verdict. */
  readonly investigation: {
    readonly claims: readonly {
      readonly confidence: string;
      readonly evidenceIds: unknown;
      readonly text: string;
    }[];
    readonly completedAt: Date | null;
    readonly confidence: string | null;
    readonly failureCode: string | null;
    readonly model: string | null;
    readonly probableCause: string | null;
    readonly provider: string;
    readonly recommendedAction: string | null;
    readonly status: string;
    readonly summary: string | null;
    readonly runbookCitations: readonly {
      readonly chunkId: string;
      readonly contentHash: string;
      readonly documentId: string;
      readonly documentVersion: string;
      readonly excerpt: string;
      readonly heading: string;
      readonly title: string;
    }[];
    readonly toolCalls: readonly {
      readonly durationMs: number;
      readonly evidenceIds: unknown;
      readonly failureCode: string | null;
      readonly resultBytes: number;
      readonly status: string;
      readonly toolName: string;
    }[];
  } | null;
  readonly metricSnapshots: readonly {
    readonly errorRate: number;
    readonly p50LatencyMs: number;
    readonly p95LatencyMs: number;
    readonly p99LatencyMs: number;
    readonly requestCount: number;
    readonly serverErrorCount: number;
    readonly version: string;
  }[];
  readonly policyViolations: readonly {
    readonly code: string;
    readonly message: string;
    readonly observedValue: number | null;
    readonly severity: 'CRITICAL' | 'INFO' | 'WARNING';
    readonly threshold: number | null;
    readonly unit: string;
  }[];
}

export interface AnalysisReportLookup {
  readonly release: ReleaseRecord;
  readonly report: AnalysisReportRecord | null;
}

export class IdempotencyKeyReuseError extends Error {
  public constructor() {
    super('The Idempotency-Key was already used with a different release command.');
    this.name = 'IdempotencyKeyReuseError';
  }
}

export class ReleaseIdentityConflictError extends Error {
  public constructor() {
    super('The service, candidate version, and Jenkins build already identify another release.');
    this.name = 'ReleaseIdentityConflictError';
  }
}

export class ReleaseLeaseHeldError extends Error {
  public constructor(
    readonly service: string,
    readonly releaseId: string,
    readonly expiresAt: Date,
  ) {
    super(`Service ${service} is leased by release ${releaseId} until ${expiresAt.toISOString()}.`);
    this.name = 'ReleaseLeaseHeldError';
  }
}

export class ReleaseNotFoundError extends Error {
  public constructor(readonly releaseId: string) {
    super(`Release ${releaseId} was not found.`);
    this.name = 'ReleaseNotFoundError';
  }
}

export class ReleaseStateConflictError extends Error {
  public constructor(
    readonly releaseId: string,
    readonly actualStatus: ReleaseStatus,
  ) {
    super(
      `Release ${releaseId} is currently ${actualStatus}; the expected state no longer matches.`,
    );
    this.name = 'ReleaseStateConflictError';
  }
}

export class ReleaseLeaseLostError extends Error {
  public constructor(readonly releaseId: string) {
    super(
      `The lease for release ${releaseId} is missing, expired, or no longer owned by this caller.`,
    );
    this.name = 'ReleaseLeaseLostError';
  }
}

export class DeploymentConfirmationConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'DeploymentConfirmationConflictError';
  }
}

export class ReleaseRepository {
  public constructor(
    private readonly database: PrismaDatabase,
    private readonly config: ApiConfig,
  ) {}

  async createRelease(
    command: CreateReleaseCommand,
    idempotencyKey: string,
  ): Promise<CreateReleaseResult> {
    const fingerprint = fingerprintReleaseCommand(command);

    return this.runSerializable(async transaction => {
      const replay = await transaction.idempotencyRecord.findUnique({
        where: {
          operation_idempotencyKey: {
            operation: CREATE_RELEASE_OPERATION,
            idempotencyKey,
          },
        },
        include: { release: true },
      });

      if (replay) {
        if (replay.requestFingerprint !== fingerprint) {
          throw new IdempotencyKeyReuseError();
        }

        const lease = await transaction.releaseLease.findUnique({
          where: { releaseId: replay.releaseId },
        });

        return {
          created: false,
          lease: lease ? toLeaseRecord(lease) : null,
          release: toReleaseRecord(replay.release),
        };
      }

      const sameRelease = await transaction.release.findUnique({
        where: {
          service_candidateVersion_jenkinsBuildNumber: {
            service: command.service,
            candidateVersion: command.candidateVersion,
            jenkinsBuildNumber: command.jenkinsBuildNumber,
          },
        },
      });

      if (sameRelease) {
        if (sameRelease.requestFingerprint !== fingerprint) {
          throw new ReleaseIdentityConflictError();
        }

        await transaction.idempotencyRecord.create({
          data: {
            operation: CREATE_RELEASE_OPERATION,
            idempotencyKey,
            requestFingerprint: fingerprint,
            releaseId: sameRelease.id,
          },
        });

        const lease = await transaction.releaseLease.findUnique({
          where: { releaseId: sameRelease.id },
        });

        return {
          created: false,
          lease: lease ? toLeaseRecord(lease) : null,
          release: toReleaseRecord(sameRelease),
        };
      }

      const now = new Date();
      const activeLease = await transaction.releaseLease.findUnique({
        where: { service: command.service },
      });

      if (activeLease && activeLease.expiresAt > now) {
        throw new ReleaseLeaseHeldError(
          activeLease.service,
          activeLease.releaseId,
          activeLease.expiresAt,
        );
      }

      if (activeLease) {
        await transaction.releaseLease.delete({ where: { service: command.service } });
      }

      const release = await transaction.release.create({
        data: {
          service: command.service,
          baselineVersion: command.baselineVersion,
          candidateVersion: command.candidateVersion,
          baselineImageDigest: command.baselineImageDigest,
          candidateImageDigest: command.candidateImageDigest,
          commitSha: command.commitSha,
          deploymentGeneration: command.deploymentGeneration,
          canaryPercentage: command.canaryPercentage,
          analysisWindowSeconds: command.analysisWindowSeconds,
          policyVersion: command.policyVersion,
          policySnapshot: toDatabaseJson(command.policySnapshot),
          changeSummary: command.changeSummary,
          ...(command.scenario ? { scenario: toDatabaseScenario(command.scenario) } : {}),
          jenkinsBuildNumber: command.jenkinsBuildNumber,
          jenkinsBuildUrl: command.jenkinsBuildUrl,
          requestFingerprint: fingerprint,
        },
      });
      const lease = await transaction.releaseLease.create({
        data: {
          service: command.service,
          releaseId: release.id,
          token: randomUUID(),
          expiresAt: addSeconds(now, this.config.leaseTtlSeconds),
        },
      });
      await transaction.idempotencyRecord.create({
        data: {
          operation: CREATE_RELEASE_OPERATION,
          idempotencyKey,
          requestFingerprint: fingerprint,
          releaseId: release.id,
        },
      });

      return {
        created: true,
        lease: toLeaseRecord(lease),
        release: toReleaseRecord(release),
      };
    });
  }

  async findRelease(releaseId: string): Promise<ReleaseRecord> {
    const release = await this.database.client.release.findUnique({ where: { id: releaseId } });

    if (!release) {
      throw new ReleaseNotFoundError(releaseId);
    }

    return toReleaseRecord(release);
  }

  async transitionRelease(
    releaseId: string,
    expectedStatus: ReleaseStatus,
    nextStatus: ReleaseStatus,
  ): Promise<ReleaseRecord> {
    assertReleaseTransition(expectedStatus, nextStatus);
    const now = new Date();

    return this.runSerializable(async transaction => {
      const update = await transaction.release.updateMany({
        where: { id: releaseId, status: expectedStatus },
        data: {
          status: nextStatus,
          ...(nextStatus === 'COLLECTING' ? { observationStartedAt: now } : {}),
          ...(nextStatus === 'ANALYSIS_QUEUED' ? { observationEndedAt: now } : {}),
          ...(terminalReleaseStatuses.has(nextStatus) ? { completedAt: now } : {}),
        },
      });

      if (update.count === 0) {
        const current = await transaction.release.findUnique({ where: { id: releaseId } });

        if (!current) {
          throw new ReleaseNotFoundError(releaseId);
        }

        throw new ReleaseStateConflictError(releaseId, current.status as ReleaseStatus);
      }

      const release = await transaction.release.findUnique({ where: { id: releaseId } });

      if (!release) {
        throw new ReleaseNotFoundError(releaseId);
      }

      if (terminalReleaseStatuses.has(nextStatus)) {
        await transaction.releaseLease.deleteMany({ where: { releaseId } });
      }

      return toReleaseRecord(release);
    });
  }

  async confirmDeployment(
    releaseId: string,
    confirmation: DeploymentConfirmation,
  ): Promise<DeploymentConfirmationResult> {
    return this.runSerializable(async transaction => {
      const release = await transaction.release.findUnique({ where: { id: releaseId } });

      if (!release) {
        throw new ReleaseNotFoundError(releaseId);
      }

      const existing = await transaction.deploymentEvent.findUnique({
        where: {
          releaseId_action_confirmedGeneration: {
            action: toPersistenceDeploymentAction(confirmation.action),
            confirmedGeneration: confirmation.confirmedGeneration,
            releaseId,
          },
        },
      });

      if (existing) {
        assertMatchingConfirmation(existing, confirmation);
        return {
          created: false,
          event: toDeploymentEventRecord(existing),
          release: toReleaseRecord(release),
        };
      }

      if (release.candidateVersion !== confirmation.candidateVersion) {
        throw new DeploymentConfirmationConflictError(
          `Gateway confirmed candidate ${confirmation.candidateVersion}, but release ${releaseId} expects ${release.candidateVersion}.`,
        );
      }

      let outcome: ReturnType<typeof assertDeploymentConfirmation>;

      try {
        outcome = assertDeploymentConfirmation(confirmation, release.status as ReleaseStatus);
      } catch (error) {
        if (error instanceof InvalidDeploymentConfirmationError) {
          throw new DeploymentConfirmationConflictError(error.message);
        }

        throw error;
      }

      const event = await transaction.deploymentEvent.create({
        data: {
          action: toPersistenceDeploymentAction(confirmation.action),
          candidateVersion: confirmation.candidateVersion,
          confirmedGeneration: confirmation.confirmedGeneration,
          expectedGeneration: confirmation.expectedGeneration,
          releaseId,
          stablePercentage: confirmation.stablePercentage,
          canaryPercentage: confirmation.canaryPercentage,
        },
      });

      if (!outcome.terminalReleaseStatus) {
        return {
          created: true,
          event: toDeploymentEventRecord(event),
          release: toReleaseRecord(release),
        };
      }

      const now = new Date();
      const finalized = await transaction.release.updateMany({
        where: { id: releaseId, status: outcome.requiredReleaseStatus },
        data: { completedAt: now, status: outcome.terminalReleaseStatus },
      });

      if (finalized.count !== 1) {
        throw new DeploymentConfirmationConflictError(
          `Release ${releaseId} changed state before deployment confirmation could be finalized.`,
        );
      }

      await transaction.releaseLease.deleteMany({ where: { releaseId } });
      const completedRelease = await transaction.release.findUnique({ where: { id: releaseId } });

      if (!completedRelease) {
        throw new ReleaseNotFoundError(releaseId);
      }

      return {
        created: true,
        event: toDeploymentEventRecord(event),
        release: toReleaseRecord(completedRelease),
      };
    });
  }

  async findAnalysisReport(releaseId: string): Promise<AnalysisReportLookup> {
    const release = await this.database.client.release.findUnique({
      where: { id: releaseId },
      include: {
        analysisRuns: {
          include: {
            decision: true,
            investigation: {
              include: {
                claims: { orderBy: { createdAt: 'asc' } },
                runbookCitations: {
                  include: { knowledgeChunk: { include: { document: true } } },
                  orderBy: { createdAt: 'asc' },
                },
                toolCalls: { orderBy: { createdAt: 'asc' } },
              },
            },
            metricSnapshots: { orderBy: { version: 'asc' } },
            policyViolations: { orderBy: { code: 'asc' } },
          },
          orderBy: { attempt: 'desc' },
          take: 1,
        },
      },
    });

    if (!release) {
      throw new ReleaseNotFoundError(releaseId);
    }

    const run = release.analysisRuns[0];

    if (!run || !run.decision) {
      return { release: toReleaseRecord(release), report: null };
    }

    return {
      release: toReleaseRecord(release),
      report: {
        analysisRun: {
          completedAt: run.completedAt,
          id: run.id,
          status: run.status,
          telemetryWatermark: run.telemetryWatermark,
          windowEnd: run.windowEnd,
          windowStart: run.windowStart,
        },
        decision: {
          createdAt: run.decision.createdAt,
          policyVersion: run.decision.policyVersion,
          reasons: run.decision.reasons,
          riskScore: run.decision.riskScore,
          verdict: run.decision.verdict,
        },
        investigation: run.investigation
          ? {
              claims: run.investigation.claims.map(claim => ({
                confidence: claim.confidence,
                evidenceIds: claim.evidenceIds,
                text: claim.text,
              })),
              completedAt: run.investigation.completedAt,
              confidence: run.investigation.confidence,
              failureCode: run.investigation.failureCode,
              model: run.investigation.model,
              probableCause: run.investigation.probableCause,
              provider: run.investigation.provider,
              recommendedAction: run.investigation.recommendedAction,
              runbookCitations: run.investigation.runbookCitations.map(citation => ({
                chunkId: citation.knowledgeChunk.id,
                contentHash: citation.knowledgeChunk.contentHash,
                documentId: citation.knowledgeChunk.document.id,
                documentVersion: citation.knowledgeChunk.document.contentHash,
                excerpt: citation.knowledgeChunk.content,
                heading: citation.knowledgeChunk.heading,
                title: citation.knowledgeChunk.document.title,
              })),
              status: run.investigation.status,
              summary: run.investigation.summary,
              toolCalls: run.investigation.toolCalls.map(toolCall => ({
                durationMs: toolCall.durationMs,
                evidenceIds: toolCall.evidenceIds,
                failureCode: toolCall.failureCode,
                resultBytes: toolCall.resultBytes,
                status: toolCall.status,
                toolName: toolCall.toolName,
              })),
            }
          : null,
        metricSnapshots: run.metricSnapshots.map(snapshot => ({
          errorRate: snapshot.errorRate,
          p50LatencyMs: snapshot.p50LatencyMs,
          p95LatencyMs: snapshot.p95LatencyMs,
          p99LatencyMs: snapshot.p99LatencyMs,
          requestCount: snapshot.requestCount,
          serverErrorCount: snapshot.serverErrorCount,
          version: snapshot.version,
        })),
        policyViolations: run.policyViolations.map(violation => ({
          code: violation.code,
          message: violation.message,
          observedValue: violation.observedValue,
          severity: violation.severity,
          threshold: violation.threshold,
          unit: violation.unit,
        })),
      },
    };
  }

  async renewLease(releaseId: string, token: string): Promise<ReleaseLeaseRecord> {
    const now = new Date();
    const expiresAt = addSeconds(now, this.config.leaseTtlSeconds);
    const update = await this.database.client.releaseLease.updateMany({
      where: {
        releaseId,
        token,
        expiresAt: { gt: now },
      },
      data: { expiresAt },
    });

    if (update.count !== 1) {
      throw new ReleaseLeaseLostError(releaseId);
    }

    const lease = await this.database.client.releaseLease.findUnique({ where: { releaseId } });

    if (!lease) {
      throw new ReleaseLeaseLostError(releaseId);
    }

    return toLeaseRecord(lease);
  }

  private async runSerializable<Result>(
    work: (transaction: Prisma.TransactionClient) => Promise<Result>,
  ): Promise<Result> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.database.client.$transaction(work, {
          isolationLevel: 'Serializable',
          maxWait: 5_000,
          timeout: 10_000,
        });
      } catch (error) {
        const code = prismaErrorCode(error);

        if (code && serializableRetryCodes.has(code) && attempt < 2) {
          continue;
        }

        throw error;
      }
    }

    throw new Error('Unreachable serializable transaction retry state.');
  }
}

function addSeconds(value: Date, seconds: number): Date {
  return new Date(value.getTime() + seconds * 1_000);
}

function prismaErrorCode(error: unknown): string | undefined {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return error.code;
  }

  return undefined;
}

function toDatabaseJson(value: JsonValue): Prisma.InputJsonValue | Prisma.JsonNullValueInput {
  // Zod admits only JSON data at the HTTP boundary. The round-trip also turns
  // readonly domain arrays/objects into Prisma's mutable input representation.
  if (value === null) {
    return Prisma.JsonNull;
  }

  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function toDatabaseScenario(value: NonNullable<CreateReleaseCommand['scenario']>): ReleaseScenario {
  const scenarios: Record<NonNullable<CreateReleaseCommand['scenario']>, ReleaseScenario> = {
    bad: ReleaseScenario.BAD,
    good: ReleaseScenario.GOOD,
    warning: ReleaseScenario.WARNING,
  };

  const scenario = scenarios[value];

  if (!scenario) {
    throw new Error(`Unsupported release scenario: ${value}`);
  }

  return scenario;
}

function toPersistenceDeploymentAction(action: DeploymentAction): PrismaDeploymentAction {
  const actions: Record<DeploymentAction, PrismaDeploymentAction> = {
    CANARY_STARTED: PrismaDeploymentAction.CANARY_STARTED,
    PROMOTION_CONFIRMED: PrismaDeploymentAction.PROMOTION_CONFIRMED,
    ROLLBACK_CONFIRMED: PrismaDeploymentAction.ROLLBACK_CONFIRMED,
  };

  return actions[action];
}

function toDeploymentEventRecord(event: DeploymentEvent): DeploymentEventRecord {
  return {
    action: event.action as DeploymentAction,
    candidateVersion: event.candidateVersion,
    confirmedGeneration: event.confirmedGeneration,
    createdAt: event.createdAt,
    expectedGeneration: event.expectedGeneration,
    id: event.id,
    releaseId: event.releaseId,
    stablePercentage: event.stablePercentage,
    canaryPercentage: event.canaryPercentage,
  };
}

function assertMatchingConfirmation(
  event: DeploymentEvent,
  confirmation: DeploymentConfirmation,
): void {
  if (
    event.candidateVersion !== confirmation.candidateVersion ||
    event.expectedGeneration !== confirmation.expectedGeneration ||
    event.stablePercentage !== confirmation.stablePercentage ||
    event.canaryPercentage !== confirmation.canaryPercentage
  ) {
    throw new DeploymentConfirmationConflictError(
      'The gateway generation was already recorded with different deployment evidence.',
    );
  }
}

function toReleaseRecord(release: Release): ReleaseRecord {
  return {
    analysisWindowSeconds: release.analysisWindowSeconds,
    baselineImageDigest: release.baselineImageDigest,
    baselineVersion: release.baselineVersion,
    candidateImageDigest: release.candidateImageDigest,
    candidateVersion: release.candidateVersion,
    canaryPercentage: release.canaryPercentage,
    changeSummary: release.changeSummary,
    commitSha: release.commitSha,
    completedAt: release.completedAt,
    createdAt: release.createdAt,
    deploymentGeneration: release.deploymentGeneration,
    id: release.id,
    jenkinsBuildNumber: release.jenkinsBuildNumber,
    jenkinsBuildUrl: release.jenkinsBuildUrl,
    observationEndedAt: release.observationEndedAt,
    observationStartedAt: release.observationStartedAt,
    policySnapshot: release.policySnapshot,
    policyVersion: release.policyVersion,
    scenario: release.scenario
      ? (release.scenario.toLowerCase() as NonNullable<ReleaseRecord['scenario']>)
      : null,
    service: release.service,
    status: release.status as ReleaseStatus,
    updatedAt: release.updatedAt,
  };
}

function toLeaseRecord(lease: ReleaseLease): ReleaseLeaseRecord {
  return {
    expiresAt: lease.expiresAt,
    releaseId: lease.releaseId,
    service: lease.service,
    token: lease.token,
  };
}
