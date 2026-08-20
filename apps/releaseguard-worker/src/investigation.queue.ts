import type { OnApplicationShutdown } from '@nestjs/common';
import {
  INVESTIGATE_JOB_NAME,
  RELEASE_INVESTIGATION_QUEUE,
  type InvestigationJobPayload,
} from '@releaseguard/domain';
import { Queue } from 'bullmq';

import type { InvestigationRequest } from './investigation.types.js';
import type { WorkerConfig } from './runtime-config.js';

/** Produces one non-retrying, idempotent enrichment job per analysis run. */
export class ReleaseInvestigationQueue implements OnApplicationShutdown {
  private readonly queue: Queue<InvestigationJobPayload>;

  public constructor(config: WorkerConfig) {
    this.queue = new Queue(RELEASE_INVESTIGATION_QUEUE, {
      connection: { url: config.redisUrl },
      defaultJobOptions: { attempts: 1, removeOnComplete: false, removeOnFail: false },
    });
  }

  async enqueue(request: InvestigationRequest): Promise<void> {
    await this.queue.add(
      INVESTIGATE_JOB_NAME,
      { analysisRunId: request.analysisRunId, releaseId: request.releaseId },
      { jobId: request.queueJobId },
    );
  }

  onApplicationShutdown(): Promise<void> {
    return this.queue.close();
  }
}
