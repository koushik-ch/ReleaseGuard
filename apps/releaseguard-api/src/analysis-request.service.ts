import type { RequestedAnalysisRun } from './analysis-request.store.js';
import type { AnalysisRequestStore } from './analysis-request.store.js';
import type { ReleaseAnalysisQueue } from './release-analysis.queue.js';

/** Durable run creation precedes queue publication; retrying this API call is safe. */
export class AnalysisRequestService {
  public constructor(
    private readonly store: AnalysisRequestStore,
    private readonly queue: ReleaseAnalysisQueue,
  ) {}

  async request(releaseId: string): Promise<RequestedAnalysisRun> {
    const run = await this.store.createOrGet(releaseId);
    await this.queue.enqueue(run);
    return run;
  }
}
