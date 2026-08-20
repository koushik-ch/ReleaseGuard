import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject } from '@nestjs/common';
import { UnrecoverableError, type Job } from 'bullmq';

import type { AnalysisJobPayload } from './analysis.types.js';
import type { ReleaseAnalysisService } from './analysis.service.js';
import { AnalysisRunNotFoundError, InvalidAnalysisRunStateError } from './analysis.store.js';
import { ANALYZE_JOB_NAME, RELEASE_ANALYSIS_QUEUE } from './worker.constants.js';
import { ANALYSIS_SERVICE } from './worker.tokens.js';
import { workerConcurrencyFromEnvironment } from './runtime-config.js';

@Processor(RELEASE_ANALYSIS_QUEUE, { concurrency: workerConcurrencyFromEnvironment() })
export class AnalysisProcessor extends WorkerHost {
  public constructor(
    @Inject(ANALYSIS_SERVICE) private readonly analysisService: ReleaseAnalysisService,
  ) {
    super();
  }

  async process(job: Job<AnalysisJobPayload>): Promise<void> {
    if (job.name !== ANALYZE_JOB_NAME) {
      throw new UnrecoverableError(`Unsupported ReleaseGuard worker job: ${job.name}`);
    }

    const maximumAttempts = job.opts.attempts ?? 1;
    const terminalQueueAttempt = job.attemptsMade + 1 >= maximumAttempts;

    try {
      await this.analysisService.execute(job.data, terminalQueueAttempt);
    } catch (error) {
      // A deleted/malformed run and an impossible state cannot become valid by
      // retrying the same immutable queue payload. Mark the BullMQ job failed
      // once while preserving retry behavior for telemetry/transport failures.
      if (
        error instanceof AnalysisRunNotFoundError ||
        error instanceof InvalidAnalysisRunStateError
      ) {
        throw new UnrecoverableError(error.message);
      }

      throw error;
    }
  }
}
