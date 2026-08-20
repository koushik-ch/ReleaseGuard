import OpenAI from 'openai';
import { parseInvestigationReport, type InvestigationReportDraft } from '@releaseguard/domain';

import type {
  InvestigationContext,
  InvestigationProvider,
  InvestigationToolClient,
} from './investigation.types.js';

type EvidenceToolResult = { readonly evidenceIds: readonly string[]; readonly result: unknown };

export class InvestigationUnavailableError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvestigationUnavailableError';
  }
}

/** The safe default: no external model is called unless explicitly configured. */
export class DisabledInvestigationProvider implements InvestigationProvider {
  readonly name = 'disabled';
  readonly model = undefined;

  async investigate(): Promise<InvestigationReportDraft> {
    throw new InvestigationUnavailableError('AI investigation is disabled by configuration.');
  }
}

/** Deterministic local provider used for tests and the documented offline demo. */
export class FixtureInvestigationProvider implements InvestigationProvider {
  readonly name = 'fixture';
  readonly model = 'releaseguard-fixture-v1';

  async investigate(
    _context: InvestigationContext,
    tools: InvestigationToolClient,
  ): Promise<InvestigationReportDraft> {
    await tools.listToolNames();
    const [metrics, runbooks] = await Promise.all([
      tools.call('get_release_metrics'),
      tools.call('search_approved_runbooks'),
    ]);
    const evidenceId = firstEvidenceId(metrics);

    return {
      claims: [
        {
          confidence: 'MEDIUM',
          evidenceIds: [evidenceId],
          text: 'Persisted candidate and baseline metrics are the primary evidence for this investigation.',
        },
      ],
      confidence: 'MEDIUM',
      probableCause:
        'Fixture provider does not infer a root cause; inspect the cited deterministic metrics.',
      recommendedAction:
        'Treat this as reviewer guidance only and retain the deterministic policy verdict.',
      ...(runbookChunkIds(runbooks).length > 0
        ? { runbookChunkIds: runbookChunkIds(runbooks) }
        : {}),
      summary: 'A bounded, evidence-cited fixture investigation completed successfully.',
    };
  }
}

/**
 * OpenAI Responses adapter. It first obtains bounded server-derived evidence through
 * MCP, then validates the model's JSON before anything is persisted. The model has
 * no authority to issue deployment commands or access raw telemetry.
 */
export class OpenAiResponsesInvestigationProvider implements InvestigationProvider {
  readonly name = 'openai-responses';

  public constructor(
    apiKey: string,
    readonly model: string,
  ) {
    this.client = new OpenAI({ apiKey, maxRetries: 0, timeout: 20_000 });
  }

  private readonly client: OpenAI;

  async investigate(
    context: InvestigationContext,
    tools: InvestigationToolClient,
  ): Promise<InvestigationReportDraft> {
    const [metrics, metadata, runbooks] = await Promise.all([
      tools.call('get_release_metrics'),
      tools.call('get_release_metadata'),
      tools.call('search_approved_runbooks'),
    ]);

    const response = await this.client.responses.create({
      input: JSON.stringify({
        candidateVersion: context.candidateVersion,
        metrics: toolResult(metrics),
        metadata: toolResult(metadata),
        runbooks: toolResult(runbooks),
        service: context.service,
      }),
      instructions:
        'You are a release-investigation assistant. Return only one JSON object with summary, probableCause, confidence, recommendedAction, claims, and optional runbookChunkIds. Each claim must contain text, confidence, and evidenceIds. Cite only evidenceIds present in the supplied evidence. Use runbookChunkIds only for reviewer guidance, never as evidence of live behavior. This is non-authoritative: never issue deployment commands or claim certainty beyond the evidence.',
      model: this.model,
      store: false,
    });

    try {
      return parseInvestigationReport(JSON.parse(response.output_text) as unknown);
    } catch (error) {
      if (error instanceof Error && error.name === 'InvalidInvestigationReportError') {
        throw error;
      }

      throw new InvestigationUnavailableError('OpenAI response was not valid investigation JSON.');
    }
  }
}

function firstEvidenceId(value: unknown): string {
  const result = toolResult(value);
  const evidenceId = result.evidenceIds[0];

  if (!evidenceId) {
    throw new InvestigationUnavailableError('MCP metrics tool returned no evidence citation.');
  }

  return evidenceId;
}

function toolResult(value: unknown): EvidenceToolResult {
  if (
    !value ||
    typeof value !== 'object' ||
    !Array.isArray((value as { evidenceIds?: unknown }).evidenceIds) ||
    !(value as { evidenceIds: unknown[] }).evidenceIds.every(item => typeof item === 'string')
  ) {
    throw new InvestigationUnavailableError('MCP tool result was malformed.');
  }

  return value as EvidenceToolResult;
}

function runbookChunkIds(value: unknown): readonly string[] {
  if (
    !value ||
    typeof value !== 'object' ||
    !Array.isArray((value as { runbookChunkIds?: unknown }).runbookChunkIds)
  ) {
    return [];
  }

  return (value as { runbookChunkIds: unknown[] }).runbookChunkIds.filter(
    (id): id is string => typeof id === 'string',
  );
}
