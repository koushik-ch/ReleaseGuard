import type { RedisOptions } from 'bullmq';

export interface WorkerConfig {
  readonly aiApiKey: string | undefined;
  readonly aiModel: string | undefined;
  readonly aiProvider: 'disabled' | 'fixture' | 'openai';
  readonly analysisClaimTtlSeconds: number;
  readonly clickhouseDatabase: string;
  readonly clickhouseErrorStatus: string;
  readonly clickhousePassword: string;
  readonly clickhouseServerSpanKind: string;
  readonly clickhouseUrl: string;
  readonly clickhouseUsername: string;
  readonly databaseUrl: string;
  readonly investigationMaximumResultBytes: number;
  readonly investigationMaximumToolCalls: number;
  readonly redisUrl: string;
  readonly workerConcurrency: number;
}

function requiredValue(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]?.trim();

  if (!value) {
    throw new Error(`${name} must be set.`);
  }

  return value;
}

function parseInteger(
  value: string | undefined,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const parsed = Number(value ?? fallback);

  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }

  return parsed;
}

function parseAbsoluteUrl(value: string, name: string, protocols: readonly string[]): string {
  try {
    const url = new URL(value);

    if (!protocols.includes(url.protocol)) {
      throw new Error(`${name} must use one of: ${protocols.join(', ')}.`);
    }

    return url.toString();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(name)) {
      throw error;
    }

    throw new Error(`${name} must be an absolute URL.`);
  }
}

export function parseWorkerConfig(environment = process.env): WorkerConfig {
  const aiProvider = parseAiProvider(environment.RELEASEGUARD_AI_PROVIDER);
  const aiApiKey = environment.OPENAI_API_KEY?.trim() || undefined;
  const aiModel = environment.RELEASEGUARD_AI_MODEL?.trim() || undefined;

  if (aiProvider === 'openai' && (!aiApiKey || !aiModel)) {
    throw new Error(
      'OPENAI_API_KEY and RELEASEGUARD_AI_MODEL must be set when RELEASEGUARD_AI_PROVIDER=openai.',
    );
  }

  return {
    aiApiKey,
    aiModel,
    aiProvider,
    analysisClaimTtlSeconds: parseInteger(
      environment.RELEASEGUARD_ANALYSIS_CLAIM_TTL_SECONDS,
      'RELEASEGUARD_ANALYSIS_CLAIM_TTL_SECONDS',
      120,
      30,
      3_600,
    ),
    clickhouseDatabase: requiredValue(environment, 'CLICKHOUSE_DB'),
    clickhouseErrorStatus: environment.CLICKHOUSE_ERROR_STATUS?.trim() || 'Error',
    clickhousePassword: requiredValue(environment, 'CLICKHOUSE_PASSWORD'),
    clickhouseServerSpanKind: environment.CLICKHOUSE_SERVER_SPAN_KIND?.trim() || 'Server',
    clickhouseUrl: parseAbsoluteUrl(
      requiredValue(environment, 'CLICKHOUSE_URL'),
      'CLICKHOUSE_URL',
      ['http:', 'https:'],
    ),
    clickhouseUsername: requiredValue(environment, 'CLICKHOUSE_USER'),
    databaseUrl: parseAbsoluteUrl(requiredValue(environment, 'DATABASE_URL'), 'DATABASE_URL', [
      'postgres:',
      'postgresql:',
    ]),
    investigationMaximumResultBytes: parseInteger(
      environment.RELEASEGUARD_INVESTIGATION_MAX_RESULT_BYTES,
      'RELEASEGUARD_INVESTIGATION_MAX_RESULT_BYTES',
      16_000,
      1_024,
      65_536,
    ),
    investigationMaximumToolCalls: parseInteger(
      environment.RELEASEGUARD_INVESTIGATION_MAX_TOOL_CALLS,
      'RELEASEGUARD_INVESTIGATION_MAX_TOOL_CALLS',
      5,
      1,
      5,
    ),
    redisUrl: parseAbsoluteUrl(requiredValue(environment, 'REDIS_URL'), 'REDIS_URL', [
      'redis:',
      'rediss:',
    ]),
    workerConcurrency: parseInteger(
      environment.RELEASEGUARD_WORKER_CONCURRENCY,
      'RELEASEGUARD_WORKER_CONCURRENCY',
      2,
      1,
      10,
    ),
  };
}

function parseAiProvider(value: string | undefined): 'disabled' | 'fixture' | 'openai' {
  const provider = value?.trim().toLowerCase() || 'disabled';
  if (provider === 'disabled' || provider === 'fixture' || provider === 'openai') {
    return provider;
  }

  throw new Error('RELEASEGUARD_AI_PROVIDER must be disabled, fixture, or openai.');
}

/** BullMQ accepts the URL directly; maxRetriesPerRequest is required for workers. */
export function redisConnectionOptions(config: WorkerConfig): RedisOptions {
  return {
    maxRetriesPerRequest: null,
    url: config.redisUrl,
  };
}

/** Decorators run at module evaluation time, before Nest dependency injection. */
export function workerConcurrencyFromEnvironment(environment = process.env): number {
  return parseInteger(
    environment.RELEASEGUARD_WORKER_CONCURRENCY,
    'RELEASEGUARD_WORKER_CONCURRENCY',
    2,
    1,
    10,
  );
}
