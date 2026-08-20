import {
  AnalysisRunStatus,
  Prisma,
  ReleaseStatus,
  type PrismaDatabase,
} from '@releaseguard/persistence';

const serializableRetryCodes = new Set(['P2002', 'P2034']);

export interface RequestedAnalysisRun {
  readonly analysisRunId: string;
  readonly created: boolean;
  readonly queueJobId: string;
  readonly releaseId: string;
}

export class AnalysisRequestNotReadyError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'AnalysisRequestNotReadyError';
  }
}

/** Creates one durable first analysis run; BullMQ delivery is a separate retryable side effect. */
export class AnalysisRequestStore {
  public constructor(private readonly database: PrismaDatabase) {}

  async createOrGet(releaseId: string): Promise<RequestedAnalysisRun> {
    return this.runSerializable(async transaction => {
      const existing = await transaction.analysisRun.findUnique({
        where: { releaseId_attempt: { attempt: 1, releaseId } },
      });

      if (existing) {
        return {
          analysisRunId: existing.id,
          created: false,
          queueJobId: existing.queueJobId,
          releaseId,
        };
      }

      const release = await transaction.release.findUnique({ where: { id: releaseId } });

      if (!release) {
        throw new AnalysisRequestNotReadyError(`Release ${releaseId} was not found.`);
      }

      if (release.status !== ReleaseStatus.ANALYSIS_QUEUED) {
        throw new AnalysisRequestNotReadyError(
          `Release ${releaseId} must be ANALYSIS_QUEUED before analysis can be requested.`,
        );
      }

      if (!release.observationStartedAt || !release.observationEndedAt) {
        throw new AnalysisRequestNotReadyError(
          `Release ${releaseId} must have a closed observation window before analysis can be requested.`,
        );
      }

      if (release.observationEndedAt <= release.observationStartedAt) {
        throw new AnalysisRequestNotReadyError(
          `Release ${releaseId} has an invalid observation window.`,
        );
      }

      const queueJobId = `analysis-${releaseId}-1`;
      const run = await transaction.analysisRun.create({
        data: {
          attempt: 1,
          queueJobId,
          releaseId,
          status: AnalysisRunStatus.QUEUED,
          windowEnd: release.observationEndedAt,
          windowStart: release.observationStartedAt,
        },
      });

      return {
        analysisRunId: run.id,
        created: true,
        queueJobId: run.queueJobId,
        releaseId,
      };
    });
  }

  /**
   * A duplicate POST can race immediately after the first request commits its
   * analysis row. Retrying only serialization and unique-key races makes that
   * replay converge on the durable row instead of returning a false 500.
   */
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
        if (isRetryableTransactionError(error) && attempt < 2) {
          continue;
        }

        throw error;
      }
    }

    throw new Error('Unreachable serializable transaction retry state.');
  }
}

function isRetryableTransactionError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && serializableRetryCodes.has(error.code)
  );
}
