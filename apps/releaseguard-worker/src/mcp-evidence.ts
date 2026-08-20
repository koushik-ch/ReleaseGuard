import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { TelemetryRepository } from '@releaseguard/domain';

import type {
  InvestigationContext,
  InvestigationEvidence,
  InvestigationStore,
  InvestigationToolClient,
} from './investigation.types.js';
import type { PostgreSqlRunbookRepository } from './runbook.repository.js';

const toolNames = [
  'get_release_metrics',
  'get_canonical_operation_counts',
  'get_slow_operations',
  'get_error_signatures',
  'get_release_metadata',
  'search_approved_runbooks',
] as const;

type ToolName = (typeof toolNames)[number];

export class McpToolDeniedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'McpToolDeniedError';
  }
}

/**
 * A real MCP Server/Client pair over the SDK's private in-memory transport.
 * The transport is intentionally replaceable; no browser or public endpoint can
 * invoke these tools.
 */
export class BoundedMcpEvidenceClient implements InvestigationToolClient {
  private callCount = 0;

  private constructor(
    private readonly client: Client,
    private readonly context: InvestigationContext,
    private readonly server: Server,
    private readonly store: InvestigationStore,
    private readonly maximumResultBytes: number,
    private readonly maximumToolCalls: number,
  ) {}

  static async create(
    context: InvestigationContext,
    store: InvestigationStore,
    telemetry: TelemetryRepository,
    runbooks: PostgreSqlRunbookRepository,
    maximumToolCalls: number,
    maximumResultBytes: number,
  ): Promise<BoundedMcpEvidenceClient> {
    const server = createEvidenceServer(context, store, telemetry, runbooks, maximumResultBytes);
    const client = new Client({ name: 'releaseguard-investigator', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    return new BoundedMcpEvidenceClient(
      client,
      context,
      server,
      store,
      maximumResultBytes,
      maximumToolCalls,
    );
  }

  async listToolNames(): Promise<readonly string[]> {
    const response = await this.client.listTools();
    return response.tools.map(tool => tool.name);
  }

  async call(toolName: string, argumentsValue: Record<string, unknown> = {}): Promise<unknown> {
    const startedAt = Date.now();
    const typedName = parseToolName(toolName);

    if (this.callCount >= this.maximumToolCalls) {
      await this.record(typedName, 'DENIED', startedAt, 0, [], 'McpToolCallLimitExceeded');
      throw new McpToolDeniedError('MCP tool-call limit exceeded.');
    }

    this.callCount += 1;

    try {
      const response = await this.client.callTool({ arguments: argumentsValue, name: typedName });
      const content = response.content as Array<{ readonly text?: string; readonly type?: string }>;
      const first = content[0];

      if (!first || first.type !== 'text' || typeof first.text !== 'string') {
        throw new Error('MCP tool returned no text result.');
      }

      const byteCount = Buffer.byteLength(first.text, 'utf8');

      if (byteCount > this.maximumResultBytes) {
        await this.record(
          typedName,
          'DENIED',
          startedAt,
          byteCount,
          [],
          'McpToolResultLimitExceeded',
        );
        throw new McpToolDeniedError('MCP tool result exceeded the byte limit.');
      }

      const parsed = JSON.parse(first.text) as { evidenceIds?: unknown };
      const evidenceIds = parseEvidenceIds(parsed.evidenceIds);
      await this.record(typedName, 'SUCCEEDED', startedAt, byteCount, evidenceIds);
      return parsed;
    } catch (error) {
      if (!(error instanceof McpToolDeniedError)) {
        await this.record(typedName, 'FAILED', startedAt, 0, [], failureCode(error));
      }

      throw error;
    }
  }

  async close(): Promise<void> {
    await Promise.all([this.client.close(), this.server.close()]);
  }

  private record(
    toolName: ToolName,
    status: 'DENIED' | 'FAILED' | 'SUCCEEDED',
    startedAt: number,
    resultBytes: number,
    evidenceIds: readonly string[],
    failureCode?: string,
  ): Promise<void> {
    return this.store.recordToolCall(
      this.context.investigationReportId,
      toolName,
      status,
      Math.max(0, Date.now() - startedAt),
      resultBytes,
      evidenceIds,
      failureCode,
    );
  }
}

function createEvidenceServer(
  context: InvestigationContext,
  store: InvestigationStore,
  telemetry: TelemetryRepository,
  runbooks: PostgreSqlRunbookRepository,
  maximumResultBytes: number,
): Server {
  const server = new Server(
    { name: 'releaseguard-evidence', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolNames.map(name => ({
      description: toolDescriptions[name],
      inputSchema: { additionalProperties: false, properties: {}, type: 'object' as const },
      name,
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const name = parseToolName(request.params.name);
    assertEmptyArguments(request.params.arguments);
    const result = await invokeTool(name, context, store, telemetry, runbooks);
    const serialized = JSON.stringify(result);

    if (Buffer.byteLength(serialized, 'utf8') > maximumResultBytes) {
      throw new McpToolDeniedError('MCP server refused an oversized result.');
    }

    return { content: [{ text: serialized, type: 'text' as const }] };
  });

  return server;
}

async function invokeTool(
  name: ToolName,
  context: InvestigationContext,
  store: InvestigationStore,
  telemetry: TelemetryRepository,
  runbooks: PostgreSqlRunbookRepository,
): Promise<{
  readonly evidenceIds: readonly string[];
  readonly result: unknown;
  readonly runbookChunkIds?: readonly string[];
}> {
  if (name === 'get_release_metrics') {
    return fromExisting(context, 'METRIC');
  }

  if (name === 'get_release_metadata') {
    return fromExisting(context, 'METADATA');
  }

  if (name === 'search_approved_runbooks') {
    const result = await runbooks.search(context.service, deriveRunbookTerms(context));
    return { evidenceIds: [], result, runbookChunkIds: result.map(hit => hit.chunkId) };
  }

  if (name === 'get_canonical_operation_counts') {
    const result = await telemetry.getCanonicalOperationCounts(context.telemetry);
    return fromDerived(context, store, 'OPERATION', 'Canonical operation counts', result);
  }

  if (name === 'get_slow_operations') {
    const result = await telemetry.getSlowOperations(context.telemetry);
    return fromDerived(context, store, 'SLOW_OPERATION', 'Candidate slow operations', result);
  }

  const result = await telemetry.getErrorSignatures(context.telemetry);
  return fromDerived(context, store, 'ERROR_SIGNATURE', 'Candidate error signatures', result);
}

function fromExisting(
  context: InvestigationContext,
  type: InvestigationEvidence['type'],
): { readonly evidenceIds: readonly string[]; readonly result: unknown } {
  const evidence = context.evidence.find(item => item.type === type);

  if (!evidence) {
    throw new Error(`Required ${type} evidence was not created for this analysis run.`);
  }

  return { evidenceIds: [evidence.id], result: evidence.payload };
}

async function fromDerived(
  context: InvestigationContext,
  store: InvestigationStore,
  type: 'ERROR_SIGNATURE' | 'OPERATION' | 'SLOW_OPERATION',
  title: string,
  result: unknown,
): Promise<{
  readonly evidenceIds: readonly string[];
  readonly result: unknown;
  readonly runbookChunkIds?: readonly string[];
}> {
  const evidence = await store.recordEvidence(context, {
    payload: JSON.parse(JSON.stringify(result)) as InvestigationEvidence['payload'],
    title,
    type,
  });
  return { evidenceIds: [evidence.id], result };
}

function parseToolName(value: string): ToolName {
  if (!toolNames.includes(value as ToolName)) {
    throw new McpToolDeniedError('Requested MCP tool is not allow-listed.');
  }

  return value as ToolName;
}

function assertEmptyArguments(value: Record<string, unknown> | undefined): void {
  if (value && Object.keys(value).length > 0) {
    throw new McpToolDeniedError('MCP tool arguments are server-derived for this analysis run.');
  }
}

function parseEvidenceIds(value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new Error('MCP tool result did not provide server-generated evidence IDs.');
  }

  return value;
}

function failureCode(error: unknown): string {
  const name = error instanceof Error ? error.name : 'McpToolFailure';
  return /^[A-Za-z0-9_.-]{1,100}$/.test(name) ? name : 'McpToolFailure';
}

function deriveRunbookTerms(context: InvestigationContext): readonly string[] {
  const source = JSON.stringify(context.evidence).toLowerCase();
  const knownTerms = ['latency', 'inventory', 'error', 'rollback', 'policy', 'checkout'];
  return knownTerms.filter(term => term === 'checkout' || source.includes(term));
}

const toolDescriptions: Readonly<Record<ToolName, string>> = {
  get_canonical_operation_counts: 'Read active-run canonical operation aggregates only.',
  get_error_signatures: 'Read active-run sanitized candidate error signatures only.',
  get_release_metadata: 'Read immutable active-run release identity and policy metadata only.',
  get_release_metrics: 'Read persisted active-run stable and candidate metric evidence only.',
  search_approved_runbooks:
    'Search reviewed, service-scoped runbook excerpts using server-derived terms only.',
  get_slow_operations: 'Read active-run bounded candidate slow-operation summaries only.',
};
