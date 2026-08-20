import type { OnApplicationShutdown } from '@nestjs/common';
import {
  ANALYZE_JOB_NAME,
  DEFAULT_ANALYSIS_BACKOFF_MS,
  DEFAULT_ANALYSIS_JOB_ATTEMPTS,
  RELEASE_ANALYSIS_QUEUE,
  type AnalysisJobPayload,
} from '@releaseguard/domain';
import { Queue } from 'bullmq';

import type { RequestedAnalysisRun } from './analysis-request.store.js';
import type { ApiConfig } from './runtime-config.js';

/** The API produces a deterministic job ID; BullMQ then deduplicates API retries. */
export class ReleaseAnalysisQueue implements OnApplicationShutdown {
  private readonly queue: Queue<AnalysisJobPayload>;

  public constructor(config: ApiConfig) {
    this.queue = new Queue(RELEASE_ANALYSIS_QUEUE, {
      connection: { url: config.redisUrl },
      defaultJobOptions: {
        attempts: DEFAULT_ANALYSIS_JOB_ATTEMPTS,
        backoff: { delay: DEFAULT_ANALYSIS_BACKOFF_MS, type: 'exponential' },
        removeOnComplete: false,
        removeOnFail: false,
      },
    });
  }

  async enqueue(run: RequestedAnalysisRun): Promise<void> {
    await this.queue.add(
      ANALYZE_JOB_NAME,
      { analysisRunId: run.analysisRunId, releaseId: run.releaseId },
      { jobId: run.queueJobId },
    );
  }

  onApplicationShutdown(): Promise<void> {
    return this.queue.close();
  }
}
