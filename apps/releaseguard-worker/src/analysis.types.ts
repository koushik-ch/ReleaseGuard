import type {
  AnalysisJobPayload,
  JsonValue,
  MetricComparison,
  ReleaseDecision,
} from '@releaseguard/domain';

export type { AnalysisJobPayload } from '@releaseguard/domain';

export interface AnalysisRelease {
  readonly baselineVersion: string;
  readonly candidateVersion: string;
  readonly id: string;
  readonly policySnapshot: JsonValue;
  readonly policyVersion: string;
}

export interface ClaimedAnalysisRun {
  readonly analysisRunId: string;
  readonly release: AnalysisRelease;
  readonly releaseId: string;
  readonly windowEnd: Date;
  readonly windowStart: Date;
}

export type AnalysisClaimResult =
  | { readonly kind: 'already-completed' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'claimed'; readonly run: ClaimedAnalysisRun };

export interface CompletedAnalysis {
  readonly comparison: MetricComparison | null;
  readonly decision: ReleaseDecision;
  readonly policyVersion: string;
  readonly telemetryWatermark: Date | null;
}

export interface AnalysisStore {
  claim(job: AnalysisJobPayload): Promise<AnalysisClaimResult>;
  complete(runId: string, completed: CompletedAnalysis): Promise<void>;
  fail(
    runId: string,
    failure: { readonly code: string; readonly retryable: boolean; readonly terminal: boolean },
  ): Promise<void>;
}
