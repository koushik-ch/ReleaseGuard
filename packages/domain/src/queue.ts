/** Stable queue protocol shared by the API producer and WorkerHost consumer. */
export const RELEASE_ANALYSIS_QUEUE = 'release-analysis';
export const ANALYZE_JOB_NAME = 'analyze';
export const DEFAULT_ANALYSIS_JOB_ATTEMPTS = 3;
export const DEFAULT_ANALYSIS_BACKOFF_MS = 1_000;

/** Investigation never determines orchestration and therefore does not retry. */
export const RELEASE_INVESTIGATION_QUEUE = 'release-investigation';
export const INVESTIGATE_JOB_NAME = 'investigate';

export interface AnalysisJobPayload {
  readonly analysisRunId: string;
  readonly releaseId: string;
}

export interface InvestigationJobPayload {
  readonly analysisRunId: string;
  readonly releaseId: string;
}
