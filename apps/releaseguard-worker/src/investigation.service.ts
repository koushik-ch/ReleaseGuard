import {
  InvalidInvestigationReportError,
  type InvestigationJobPayload,
} from '@releaseguard/domain';

import { BoundedMcpEvidenceClient } from './mcp-evidence.js';
import { InvestigationUnavailableError } from './investigation.provider.js';
import type { ReleaseInvestigationQueue } from './investigation.queue.js';
import type { WorkerConfig } from './runtime-config.js';
import type { InvestigationDependencies, InvestigationStore } from './investigation.types.js';

/** Creates the durable record before enqueueing, so queue failure is visible in the report. */
export class InvestigationRequestService {
  public constructor(
    private readonly store: InvestigationStore,
    private readonly queue: ReleaseInvestigationQueue,
  ) {}

  async request(analysisRunId: string, releaseId: string): Promise<void> {
    const request = await this.store.createOrGet(analysisRunId, releaseId);

    if (!request.created) {
      return;
    }

    try {
      await this.queue.enqueue(request);
    } catch (error) {
      const context = await this.store.claim(analysisRunId);
      if (context) {
        await this.store.markUnavailable(context.investigationReportId, failureCode(error));
      }
    }
  }
}

export class ReleaseInvestigationService {
  public constructor(
    private readonly dependencies: InvestigationDependencies,
    private readonly config: WorkerConfig,
  ) {}

  async execute(job: InvestigationJobPayload): Promise<void> {
    const context = await this.dependencies.store.claim(job.analysisRunId);
    if (!context) {
      return;
    }

    let tools: BoundedMcpEvidenceClient | undefined;
    try {
      tools = await BoundedMcpEvidenceClient.create(
        context,
        this.dependencies.store,
        this.dependencies.telemetry,
        this.dependencies.runbooks,
        this.config.investigationMaximumToolCalls,
        this.config.investigationMaximumResultBytes,
      );
      const report = await this.dependencies.provider.investigate(context, tools);
      await this.dependencies.store.complete(context.investigationReportId, report);
    } catch (error) {
      const code =
        error instanceof InvalidInvestigationReportError
          ? 'InvalidInvestigationReport'
          : error instanceof InvestigationUnavailableError
            ? error.name
            : failureCode(error);
      await this.dependencies.store.markUnavailable(context.investigationReportId, code);
    } finally {
      await tools?.close();
    }
  }
}

function failureCode(error: unknown): string {
  const name = error instanceof Error ? error.name : 'InvestigationFailure';
  return /^[A-Za-z0-9_.-]{1,100}$/.test(name) ? name : 'InvestigationFailure';
}
