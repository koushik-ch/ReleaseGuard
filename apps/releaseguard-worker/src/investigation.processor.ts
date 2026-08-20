import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject } from '@nestjs/common';
import { UnrecoverableError, type Job } from 'bullmq';
import {
  INVESTIGATE_JOB_NAME,
  RELEASE_INVESTIGATION_QUEUE,
  type InvestigationJobPayload,
} from '@releaseguard/domain';

import type { ReleaseInvestigationService } from './investigation.service.js';
import { INVESTIGATION_SERVICE } from './worker.tokens.js';
import { workerConcurrencyFromEnvironment } from './runtime-config.js';

@Processor(RELEASE_INVESTIGATION_QUEUE, { concurrency: workerConcurrencyFromEnvironment() })
export class InvestigationProcessor extends WorkerHost {
  public constructor(
    @Inject(INVESTIGATION_SERVICE)
    private readonly investigationService: ReleaseInvestigationService,
  ) {
    super();
  }

  async process(job: Job<InvestigationJobPayload>): Promise<void> {
    if (job.name !== INVESTIGATE_JOB_NAME) {
      throw new UnrecoverableError(`Unsupported ReleaseGuard investigation job: ${job.name}`);
    }

    await this.investigationService.execute(job.data);
  }
}
