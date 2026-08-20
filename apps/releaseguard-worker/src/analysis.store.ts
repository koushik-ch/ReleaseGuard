import {
  AnalysisFailureKind,
  AnalysisRunStatus,
  ReleaseStatus,
  type Release,
  type Prisma,
  type PrismaDatabase,
} from '@releaseguard/persistence';
import type { JsonValue, PolicyViolation } from '@releaseguard/domain';

import type {
  AnalysisClaimResult,
  AnalysisJobPayload,
  AnalysisStore,
  ClaimedAnalysisRun,
  CompletedAnalysis,
} from './analysis.types.js';
import type { WorkerConfig } from './runtime-config.js';

export class AnalysisRunNotFoundError extends Error {
  public constructor(readonly runId: string) {
    super(`Analysis run ${runId} was not found.`);
    this.name = 'AnalysisRunNotFoundError';
  }
}

export class InvalidAnalysisRunStateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidAnalysisRunStateError';
  }
}

/**
 * PostgreSQL remains the source of truth for queue ownership. BullMQ delivery
 * is at-least-once, so a job is allowed to write a result only after this store
 * atomically claims the matching run.
 */
export class PrismaAnalysisStore implements AnalysisStore {
  public constructor(
    private readonly database: PrismaDatabase,
    private readonly config: WorkerConfig,
  ) {}

  async claim(job: AnalysisJobPayload): Promise<AnalysisClaimResult> {
    const now = new Date();
    const claimExpiresAt = new Date(now.getTime() + this.config.analysisClaimTtlSeconds * 1_000);

    return this.database.client.$transaction(
      async transaction => {
        const run = await transaction.analysisRun.findUnique({
          where: { id: job.analysisRunId },
          include: { release: true },
        });

        if (!run || run.releaseId !== job.releaseId) {
          throw new AnalysisRunNotFoundError(job.analysisRunId);
        }

        if (run.status === AnalysisRunStatus.COMPLETED) {
          return { kind: 'already-completed' };
        }

        const canClaim =
          run.status === AnalysisRunStatus.QUEUED ||
          (run.status === AnalysisRunStatus.RUNNING &&
            run.claimExpiresAt !== null &&
            run.claimExpiresAt < now);

        if (!canClaim) {
          return { kind: 'busy' };
        }

        if (
          run.release.status !== ReleaseStatus.ANALYSIS_QUEUED &&
          run.release.status !== ReleaseStatus.ANALYZING
        ) {
          throw new InvalidAnalysisRunStateError(
            `Release ${run.releaseId} cannot be analyzed from ${run.release.status}.`,
          );
        }

        const claimed = await transaction.analysisRun.updateMany({
          where: {
            id: run.id,
            OR: [
              { status: AnalysisRunStatus.QUEUED },
              {
                claimExpiresAt: { lt: now },
                status: AnalysisRunStatus.RUNNING,
              },
            ],
          },
          data: {
            claimExpiresAt,
            claimedAt: now,
            failureCode: null,
            failureKind: null,
            processingAttempt: { increment: 1 },
            startedAt: run.startedAt ?? now,
            status: AnalysisRunStatus.RUNNING,
          },
        });

        if (claimed.count !== 1) {
          return { kind: 'busy' };
        }

        if (run.release.status === ReleaseStatus.ANALYSIS_QUEUED) {
          const transitioned = await transaction.release.updateMany({
            where: { id: run.releaseId, status: ReleaseStatus.ANALYSIS_QUEUED },
            data: { status: ReleaseStatus.ANALYZING },
          });

          if (transitioned.count !== 1) {
            throw new InvalidAnalysisRunStateError(
              `Release ${run.releaseId} changed state while its analysis was being claimed.`,
            );
          }
        }

        return { kind: 'claimed', run: toClaimedRun(run.release, run) };
      },
      { isolationLevel: 'Serializable', maxWait: 5_000, timeout: 10_000 },
    );
  }

  async complete(runId: string, completed: CompletedAnalysis): Promise<void> {
    const now = new Date();

    await this.database.client.$transaction(
      async transaction => {
        const run = await transaction.analysisRun.findUnique({ where: { id: runId } });

        if (!run) {
          throw new AnalysisRunNotFoundError(runId);
        }

        if (run.status === AnalysisRunStatus.COMPLETED) {
          return;
        }

        if (run.status !== AnalysisRunStatus.RUNNING) {
          throw new InvalidAnalysisRunStateError(
            `Analysis run ${runId} cannot complete from ${run.status}.`,
          );
        }

        if (completed.comparison) {
          for (const snapshot of [
            completed.comparison.baseline,
            completed.comparison.candidate,
          ] as const) {
            await transaction.metricSnapshot.upsert({
              where: {
                analysisRunId_version: {
                  analysisRunId: runId,
                  version: snapshot.version,
                },
              },
              create: {
                analysisRunId: runId,
                errorRate: snapshot.errorRate,
                p50LatencyMs: snapshot.p50LatencyMs,
                p95LatencyMs: snapshot.p95LatencyMs,
                p99LatencyMs: snapshot.p99LatencyMs,
                requestCount: snapshot.requestCount,
                serverErrorCount: snapshot.serverErrorCount,
                version: snapshot.version,
              },
              update: {},
            });
          }
        }

        await transaction.policyViolation.createMany({
          data: completed.decision.violations.map(item => toPersistedViolation(runId, item)),
          skipDuplicates: true,
        });
        await transaction.releaseDecision.create({
          data: {
            analysisRunId: runId,
            policyVersion: completed.policyVersion,
            reasons: toDatabaseJson(completed.decision.reasons),
            riskScore: completed.decision.riskScore,
            verdict: completed.decision.verdict,
          },
        });
        await transaction.analysisRun.update({
          where: { id: runId },
          data: {
            claimExpiresAt: null,
            completedAt: now,
            status: AnalysisRunStatus.COMPLETED,
            telemetryWatermark: completed.telemetryWatermark,
          },
        });
        const reportReady = await transaction.release.updateMany({
          where: { id: run.releaseId, status: ReleaseStatus.ANALYZING },
          data: { status: ReleaseStatus.REPORT_READY },
        });

        if (reportReady.count !== 1) {
          throw new InvalidAnalysisRunStateError(
            `Release ${run.releaseId} changed state before its report could be persisted.`,
          );
        }
      },
      { isolationLevel: 'Serializable', maxWait: 5_000, timeout: 10_000 },
    );
  }

  async fail(
    runId: string,
    failure: { readonly code: string; readonly retryable: boolean; readonly terminal: boolean },
  ): Promise<void> {
    const now = new Date();

    await this.database.client.$transaction(async transaction => {
      const run = await transaction.analysisRun.findUnique({ where: { id: runId } });

      if (!run || run.status === AnalysisRunStatus.COMPLETED) {
        return;
      }

      const terminal = failure.terminal || !failure.retryable;
      await transaction.analysisRun.update({
        where: { id: runId },
        data: terminal
          ? {
              claimExpiresAt: null,
              completedAt: now,
              failureCode: failure.code,
              failureKind: failure.retryable
                ? AnalysisFailureKind.RETRYABLE
                : AnalysisFailureKind.NON_RETRYABLE,
              status: AnalysisRunStatus.FAILED,
            }
          : {
              claimExpiresAt: null,
              failureCode: failure.code,
              failureKind: AnalysisFailureKind.RETRYABLE,
              status: AnalysisRunStatus.QUEUED,
            },
      });

      if (terminal) {
        await transaction.release.updateMany({
          where: { id: run.releaseId, status: ReleaseStatus.ANALYZING },
          data: { completedAt: now, status: ReleaseStatus.FAILED },
        });
      }
    });
  }
}

function toClaimedRun(
  release: Release,
  run: { id: string; releaseId: string; windowEnd: Date; windowStart: Date },
): ClaimedAnalysisRun {
  return {
    analysisRunId: run.id,
    release: {
      baselineVersion: release.baselineVersion,
      candidateVersion: release.candidateVersion,
      id: release.id,
      policySnapshot: toDomainJson(release.policySnapshot),
      policyVersion: release.policyVersion,
    },
    releaseId: run.releaseId,
    windowEnd: run.windowEnd,
    windowStart: run.windowStart,
  };
}

function toPersistedViolation(
  analysisRunId: string,
  violation: PolicyViolation,
): Prisma.PolicyViolationCreateManyInput {
  return {
    analysisRunId,
    code: violation.code,
    message: violation.message,
    observedValue: violation.observedValue,
    severity: violation.severity,
    threshold: violation.threshold,
    unit: violation.unit,
  };
}

function toDatabaseJson(value: readonly string[]): Prisma.InputJsonValue {
  return [...value] as Prisma.InputJsonArray;
}

function toDomainJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
