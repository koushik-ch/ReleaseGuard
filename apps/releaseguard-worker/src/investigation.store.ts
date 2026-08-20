import { createHash } from 'node:crypto';

import {
  AnalysisRunStatus,
  EvidenceType,
  InvestigationStatus,
  InvestigationToolStatus,
  Prisma,
  type PrismaDatabase,
} from '@releaseguard/persistence';
import type { InvestigationReportDraft, JsonValue } from '@releaseguard/domain';

import type {
  InvestigationContext,
  InvestigationEvidence,
  InvestigationRequest,
  InvestigationStore,
} from './investigation.types.js';

export class InvestigationNotReadyError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvestigationNotReadyError';
  }
}

export class PrismaInvestigationStore implements InvestigationStore {
  public constructor(
    private readonly database: PrismaDatabase,
    private readonly provider: string,
    private readonly model: string | undefined,
  ) {}

  async createOrGet(analysisRunId: string, releaseId: string): Promise<InvestigationRequest> {
    const run = await this.database.client.analysisRun.findUnique({
      where: { id: analysisRunId },
      include: { decision: true },
    });

    if (
      !run ||
      run.releaseId !== releaseId ||
      run.status !== AnalysisRunStatus.COMPLETED ||
      !run.decision
    ) {
      throw new InvestigationNotReadyError(
        `Analysis run ${analysisRunId} is not a completed deterministic report for release ${releaseId}.`,
      );
    }

    const existing = await this.database.client.investigationReport.findUnique({
      where: { analysisRunId },
    });
    const queueJobId = `investigation-${analysisRunId}`;

    if (existing) {
      return { analysisRunId, created: false, queueJobId, releaseId };
    }

    try {
      await this.database.client.investigationReport.create({
        data: {
          analysisRunId,
          ...(this.model ? { model: this.model } : {}),
          promptVersion: 'investigator-v1',
          provider: this.provider,
          status: InvestigationStatus.QUEUED,
        },
      });
      return { analysisRunId, created: true, queueJobId, releaseId };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return { analysisRunId, created: false, queueJobId, releaseId };
      }

      throw error;
    }
  }

  async claim(analysisRunId: string): Promise<InvestigationContext | null> {
    return this.database.client.$transaction(async transaction => {
      const report = await transaction.investigationReport.findUnique({
        where: { analysisRunId },
        include: {
          analysisRun: {
            include: {
              decision: true,
              evidence: true,
              metricSnapshots: { orderBy: { version: 'asc' } },
              policyViolations: { orderBy: { code: 'asc' } },
              release: true,
            },
          },
        },
      });

      if (
        !report ||
        report.status !== InvestigationStatus.QUEUED ||
        report.analysisRun.status !== AnalysisRunStatus.COMPLETED ||
        !report.analysisRun.decision
      ) {
        return null;
      }

      const claimed = await transaction.investigationReport.updateMany({
        where: { id: report.id, status: InvestigationStatus.QUEUED },
        data: { startedAt: new Date(), status: InvestigationStatus.RUNNING },
      });

      if (claimed.count !== 1) {
        return null;
      }

      const evidence = await this.ensureBaseEvidence(transaction, report.analysisRun);
      return {
        analysisRunId,
        candidateVersion: report.analysisRun.release.candidateVersion,
        evidence,
        investigationReportId: report.id,
        releaseId: report.analysisRun.releaseId,
        service: report.analysisRun.release.service,
        telemetry: {
          candidateVersion: report.analysisRun.release.candidateVersion,
          checkoutService: 'checkout-service',
          inventoryService: 'inventory-service',
          releaseId: report.analysisRun.releaseId,
          windowEnd: report.analysisRun.windowEnd,
          windowStart: report.analysisRun.windowStart,
        },
      };
    });
  }

  async complete(investigationReportId: string, draft: InvestigationReportDraft): Promise<void> {
    await this.database.client.$transaction(async transaction => {
      const report = await transaction.investigationReport.findUnique({
        where: { id: investigationReportId },
        include: { analysisRun: { include: { evidence: { select: { id: true } } } } },
      });

      if (!report || report.status !== InvestigationStatus.RUNNING) {
        return;
      }

      const evidenceIds = new Set(report.analysisRun.evidence.map(item => item.id));

      for (const claim of draft.claims) {
        for (const evidenceId of claim.evidenceIds) {
          if (!evidenceIds.has(evidenceId)) {
            throw new InvestigationNotReadyError(
              `Investigation claim cited evidence ${evidenceId} outside the active analysis run.`,
            );
          }
        }
      }

      const runbookChunkIds = draft.runbookChunkIds ?? [];
      if (runbookChunkIds.length > 0) {
        const knownChunks = await transaction.knowledgeChunk.findMany({
          where: { id: { in: [...runbookChunkIds] } },
          select: { id: true },
        });
        if (knownChunks.length !== runbookChunkIds.length) {
          throw new InvestigationNotReadyError(
            'Investigation cited an unknown approved runbook chunk.',
          );
        }
      }

      await transaction.investigationClaim.createMany({
        data: draft.claims.map(claim => ({
          confidence: claim.confidence,
          evidenceIds: toJson(claim.evidenceIds),
          investigationReportId,
          text: claim.text,
        })),
      });
      if (runbookChunkIds.length > 0) {
        await transaction.runbookCitation.createMany({
          data: runbookChunkIds.map(knowledgeChunkId => ({
            investigationReportId,
            knowledgeChunkId,
          })),
        });
      }
      await transaction.investigationReport.update({
        where: { id: investigationReportId },
        data: {
          completedAt: new Date(),
          confidence: draft.confidence,
          probableCause: draft.probableCause,
          recommendedAction: draft.recommendedAction,
          status: InvestigationStatus.COMPLETED,
          summary: draft.summary,
        },
      });
    });
  }

  async markUnavailable(investigationReportId: string, failureCode: string): Promise<void> {
    await this.database.client.investigationReport.updateMany({
      where: {
        id: investigationReportId,
        status: { in: [InvestigationStatus.QUEUED, InvestigationStatus.RUNNING] },
      },
      data: {
        completedAt: new Date(),
        failureCode: sanitizeFailureCode(failureCode),
        status: InvestigationStatus.UNAVAILABLE,
      },
    });
  }

  async recordEvidence(
    context: InvestigationContext,
    evidence: Omit<InvestigationEvidence, 'id'>,
  ): Promise<InvestigationEvidence> {
    const fingerprint = fingerprintEvidence(evidence.type, evidence.title, evidence.payload);
    const persisted = await this.database.client.evidence.upsert({
      where: {
        analysisRunId_fingerprint: {
          analysisRunId: context.analysisRunId,
          fingerprint,
        },
      },
      create: {
        analysisRunId: context.analysisRunId,
        fingerprint,
        payload: toJson(evidence.payload),
        title: evidence.title,
        type: evidence.type,
      },
      update: {},
    });

    return {
      id: persisted.id,
      payload: toDomainJson(persisted.payload),
      title: persisted.title,
      type: persisted.type,
    };
  }

  async recordToolCall(
    investigationReportId: string,
    toolName: string,
    status: 'DENIED' | 'FAILED' | 'SUCCEEDED',
    durationMs: number,
    resultBytes: number,
    evidenceIds: readonly string[],
    failureCode?: string | undefined,
  ): Promise<void> {
    await this.database.client.investigationToolCall.create({
      data: {
        durationMs,
        evidenceIds: toJson(evidenceIds),
        ...(failureCode ? { failureCode: sanitizeFailureCode(failureCode) } : {}),
        investigationReportId,
        resultBytes,
        status: InvestigationToolStatus[status],
        toolName,
      },
    });
  }

  private async ensureBaseEvidence(
    transaction: Prisma.TransactionClient,
    run: {
      readonly decision: {
        readonly policyVersion: string;
        readonly reasons: Prisma.JsonValue;
        readonly riskScore: number;
        readonly verdict: string;
      } | null;
      readonly evidence: readonly {
        readonly id: string;
        readonly payload: Prisma.JsonValue;
        readonly title: string;
        readonly type: EvidenceType;
      }[];
      readonly id: string;
      readonly metricSnapshots: readonly {
        readonly errorRate: number;
        readonly p50LatencyMs: number;
        readonly p95LatencyMs: number;
        readonly p99LatencyMs: number;
        readonly requestCount: number;
        readonly serverErrorCount: number;
        readonly version: string;
      }[];
      readonly policyViolations: readonly {
        readonly code: string;
        readonly message: string;
        readonly observedValue: number | null;
        readonly severity: string;
        readonly threshold: number | null;
        readonly unit: string;
      }[];
      readonly release: {
        readonly baselineImageDigest: string;
        readonly baselineVersion: string;
        readonly candidateImageDigest: string;
        readonly candidateVersion: string;
        readonly commitSha: string;
        readonly deploymentGeneration: number;
        readonly policyVersion: string;
        readonly service: string;
      };
    },
  ): Promise<readonly InvestigationEvidence[]> {
    const definitions: readonly Omit<InvestigationEvidence, 'id'>[] = [
      {
        payload: toDomainJson(run.metricSnapshots),
        title: 'Stable and candidate metrics',
        type: 'METRIC',
      },
      {
        payload: toDomainJson(run.policyViolations),
        title: 'Policy violations',
        type: 'POLICY',
      },
      {
        payload: toDomainJson(run.decision),
        title: 'Deterministic release decision',
        type: 'DECISION',
      },
      {
        payload: toDomainJson(run.release),
        title: 'Immutable release metadata',
        type: 'METADATA',
      },
    ];
    const existingByFingerprint = new Map(
      run.evidence.map(item => [
        fingerprintEvidence(item.type, item.title, toDomainJson(item.payload)),
        item,
      ]),
    );
    const results: InvestigationEvidence[] = [];

    for (const definition of definitions) {
      const fingerprint = fingerprintEvidence(
        definition.type,
        definition.title,
        definition.payload,
      );
      const existing = existingByFingerprint.get(fingerprint);
      const persisted =
        existing ??
        (await transaction.evidence.create({
          data: {
            analysisRunId: run.id,
            fingerprint,
            payload: toJson(definition.payload),
            title: definition.title,
            type: definition.type,
          },
        }));
      results.push({
        id: persisted.id,
        payload: toDomainJson(persisted.payload),
        title: persisted.title,
        type: persisted.type,
      });
    }

    return results;
  }
}

function fingerprintEvidence(type: string, title: string, payload: JsonValue): string {
  return createHash('sha256')
    .update(`${type}\n${title}\n${JSON.stringify(payload)}`)
    .digest('hex');
}

function toJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function toDomainJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function sanitizeFailureCode(value: string): string {
  return /^[A-Za-z0-9_.-]{1,100}$/.test(value) ? value : 'InvestigationFailure';
}
