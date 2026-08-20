import type {
  InvestigationReportDraft,
  JsonValue,
  TelemetryRepository,
} from '@releaseguard/domain';
import type { PostgreSqlRunbookRepository } from './runbook.repository.js';

export interface InvestigationRequest {
  readonly analysisRunId: string;
  readonly created: boolean;
  readonly queueJobId: string;
  readonly releaseId: string;
}

export interface InvestigationContext {
  readonly analysisRunId: string;
  readonly candidateVersion: string;
  readonly evidence: readonly InvestigationEvidence[];
  readonly investigationReportId: string;
  readonly releaseId: string;
  readonly service: string;
  readonly telemetry: {
    readonly candidateVersion: string;
    readonly checkoutService: string;
    readonly inventoryService: string;
    readonly releaseId: string;
    readonly windowEnd: Date;
    readonly windowStart: Date;
  };
}

export interface InvestigationEvidence {
  readonly id: string;
  readonly payload: JsonValue;
  readonly title: string;
  readonly type:
    | 'DECISION'
    | 'ERROR_SIGNATURE'
    | 'METADATA'
    | 'METRIC'
    | 'OPERATION'
    | 'POLICY'
    | 'SLOW_OPERATION';
}

export interface InvestigationStore {
  createOrGet(analysisRunId: string, releaseId: string): Promise<InvestigationRequest>;
  claim(analysisRunId: string): Promise<InvestigationContext | null>;
  complete(investigationReportId: string, draft: InvestigationReportDraft): Promise<void>;
  markUnavailable(investigationReportId: string, failureCode: string): Promise<void>;
  recordEvidence(
    context: InvestigationContext,
    evidence: Omit<InvestigationEvidence, 'id'>,
  ): Promise<InvestigationEvidence>;
  recordToolCall(
    investigationReportId: string,
    toolName: string,
    status: 'DENIED' | 'FAILED' | 'SUCCEEDED',
    durationMs: number,
    resultBytes: number,
    evidenceIds: readonly string[],
    failureCode?: string | undefined,
  ): Promise<void>;
}

export interface InvestigationProvider {
  readonly name: string;
  readonly model: string | undefined;
  investigate(
    context: InvestigationContext,
    tools: InvestigationToolClient,
  ): Promise<InvestigationReportDraft>;
}

export interface InvestigationToolClient {
  call(toolName: string, argumentsValue?: Record<string, unknown>): Promise<unknown>;
  listToolNames(): Promise<readonly string[]>;
}

export interface InvestigationDependencies {
  readonly provider: InvestigationProvider;
  readonly runbooks: PostgreSqlRunbookRepository;
  readonly store: InvestigationStore;
  readonly telemetry: TelemetryRepository;
}
