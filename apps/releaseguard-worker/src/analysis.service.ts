import {
  InvalidPolicyInputError,
  RiskEngine,
  parseReleasePolicy,
  type MetricComparison,
  type MetricSnapshot,
  type TelemetryRepository,
} from '@releaseguard/domain';

import type { AnalysisJobPayload, AnalysisStore } from './analysis.types.js';
import { AnalysisRunNotFoundError, InvalidAnalysisRunStateError } from './analysis.store.js';
import { TelemetryUnavailableError } from './telemetry.repository.js';
import type { InvestigationRequestService } from './investigation.service.js';

export class ReleaseAnalysisService {
  private readonly riskEngine = new RiskEngine();

  public constructor(
    private readonly store: AnalysisStore,
    private readonly telemetry: TelemetryRepository,
    private readonly investigations?: InvestigationRequestService,
  ) {}

  /**
   * Returns normally for a duplicate, completed, or terminally failed job.
   * A retryable failure is rethrown so BullMQ applies its bounded backoff.
   */
  async execute(job: AnalysisJobPayload, terminalQueueAttempt: boolean): Promise<void> {
    const claim = await this.store.claim(job);

    if (claim.kind !== 'claimed') {
      return;
    }

    try {
      const policy = parseReleasePolicy(claim.run.release.policySnapshot);

      if (policy.version !== claim.run.release.policyVersion) {
        throw new InvalidPolicyInputError(
          `Release policy version ${claim.run.release.policyVersion} does not match its snapshot.`,
        );
      }

      const query = {
        candidateVersion: claim.run.release.candidateVersion,
        checkoutService: 'checkout-service',
        inventoryService: 'inventory-service',
        releaseId: claim.run.releaseId,
        windowEnd: claim.run.windowEnd,
        windowStart: claim.run.windowStart,
      };
      const [metrics, telemetryWatermark] = await Promise.all([
        this.telemetry.getCheckoutMetrics(query),
        this.telemetry.getTelemetryWatermark(query),
      ]);
      const comparison = metricComparison(
        metrics,
        claim.run.release.baselineVersion,
        claim.run.release.candidateVersion,
      );
      const decision = this.riskEngine.evaluate(
        comparison,
        {
          telemetryWatermark,
          windowEnd: claim.run.windowEnd,
        },
        policy,
      );

      await this.store.complete(claim.run.analysisRunId, {
        comparison,
        decision,
        policyVersion: policy.version,
        telemetryWatermark,
      });
      // The AI report is enrichment, never a dependency of the deterministic
      // decision or the release state machine.
      await this.investigations?.request(claim.run.analysisRunId, claim.run.releaseId);
    } catch (error) {
      const retryable = isRetryableAnalysisError(error);
      await this.store.fail(claim.run.analysisRunId, {
        code: failureCode(error),
        retryable,
        terminal: terminalQueueAttempt || !retryable,
      });

      if (retryable && !terminalQueueAttempt) {
        throw error;
      }
    }
  }
}

function metricComparison(
  snapshots: readonly MetricSnapshot[],
  baselineVersion: string,
  candidateVersion: string,
): MetricComparison | null {
  const baseline = snapshots.find(snapshot => snapshot.version === baselineVersion);
  const candidate = snapshots.find(snapshot => snapshot.version === candidateVersion);

  return baseline && candidate ? { baseline, candidate } : null;
}

function isRetryableAnalysisError(error: unknown): boolean {
  return (
    error instanceof TelemetryUnavailableError ||
    (!(error instanceof InvalidPolicyInputError) &&
      !(error instanceof AnalysisRunNotFoundError) &&
      !(error instanceof InvalidAnalysisRunStateError))
  );
}

function failureCode(error: unknown): string {
  const name = error instanceof Error ? error.name : 'UnknownAnalysisFailure';

  return /^[A-Za-z0-9_.-]{1,100}$/.test(name) ? name : 'UnknownAnalysisFailure';
}
