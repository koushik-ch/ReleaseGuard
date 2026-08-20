import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type Span,
} from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { defaultResource, resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_INSTANCE_ID,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import {
  createServiceLogger,
  logReportableError,
  type ReportableErrorLog,
} from '@releaseguard/logging';

export type TelemetryAttributeValue = boolean | number | string;
export type TelemetryAttributes = Record<string, TelemetryAttributeValue | undefined>;
export type HeaderCarrier = Record<string, unknown>;

export interface TelemetryConfig {
  enabled: boolean;
  environment: string;
  instanceId: string;
  otlpEndpoint: string;
  serviceName: string;
  serviceVersion: string;
}

export interface ReleaseTelemetryContext {
  channel?: string;
  generation?: number | string;
  releaseId?: string;
}

export interface SpanExecutionOptions {
  attributes?: TelemetryAttributes;
  carrier?: HeaderCarrier;
  errorContext?: ReleaseTelemetryContext;
  kind?: SpanKind;
}

export interface TelemetryRuntime {
  config: TelemetryConfig;
  shutdown(): Promise<void>;
}

interface ReportableFailure {
  durationMs: number;
  error: unknown;
  operation: string;
  release: ReleaseTelemetryContext | undefined;
  span: Span;
}

const tracer = trace.getTracer('releaseguard.business-operations');
let activeRuntime: TelemetryRuntime | undefined;
let activeServiceLogger: ReturnType<typeof createServiceLogger> | undefined;

const headerGetter = {
  get(carrier: HeaderCarrier, key: string): string | string[] | undefined {
    const value = carrier[key] ?? carrier[key.toLowerCase()];

    if (typeof value === 'string') {
      return value;
    }

    if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
      return value;
    }

    return undefined;
  },
  keys(carrier: HeaderCarrier): string[] {
    return Object.keys(carrier);
  },
};

const headerSetter = {
  set(carrier: Record<string, string>, key: string, value: string): void {
    carrier[key] = value;
  },
};

export function parseTelemetryConfig(
  serviceName: string,
  serviceVersion: string,
  environment = process.env,
): TelemetryConfig {
  const configuredEndpoint = environment.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const configuredEnvironment = environment.DEPLOYMENT_ENVIRONMENT?.trim();
  const configuredInstanceId = environment.RELEASEGUARD_INSTANCE_ID?.trim();
  const enabled = parseBoolean(environment.TELEMETRY_ENABLED, 'TELEMETRY_ENABLED', true);

  return {
    enabled,
    environment: configuredEnvironment || 'demo',
    instanceId: configuredInstanceId || `${serviceName}-${serviceVersion}-${process.pid}`,
    otlpEndpoint: normalizeOtlpEndpoint(configuredEndpoint || 'http://localhost:4318'),
    serviceName,
    serviceVersion,
  };
}

export function initializeTelemetry(config: TelemetryConfig): TelemetryRuntime {
  if (activeRuntime) {
    if (
      activeRuntime.config.serviceName !== config.serviceName ||
      activeRuntime.config.instanceId !== config.instanceId
    ) {
      throw new Error('Telemetry has already been initialized for a different service process.');
    }

    return activeRuntime;
  }

  const logger = createServiceLogger({
    serviceName: config.serviceName,
    serviceVersion: config.serviceVersion,
  });
  activeServiceLogger = logger;

  if (!config.enabled) {
    activeRuntime = { config, shutdown: async () => undefined };
    return activeRuntime;
  }

  const sdk = new NodeSDK({
    autoDetectResources: false,
    instrumentations: [],
    logRecordProcessors: [
      new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter({ url: otlpSignalUrl(config.otlpEndpoint, 'logs') }),
        maxExportBatchSize: 128,
        scheduledDelayMillis: 250,
      }),
    ],
    resource: defaultResource().merge(
      resourceFromAttributes({
        [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: config.environment,
        [ATTR_SERVICE_INSTANCE_ID]: config.instanceId,
        [ATTR_SERVICE_NAME]: config.serviceName,
        [ATTR_SERVICE_VERSION]: config.serviceVersion,
      }),
    ),
    traceExporter: new OTLPTraceExporter({ url: otlpSignalUrl(config.otlpEndpoint, 'traces') }),
  });

  sdk.start();
  activeRuntime = { config, shutdown: () => sdk.shutdown() };
  logger.info({ otlp_endpoint: config.otlpEndpoint }, 'OpenTelemetry initialized');
  return activeRuntime;
}

export async function withTelemetrySpan<T>(
  operation: string,
  options: SpanExecutionOptions,
  callback: (span: Span) => Promise<T> | T,
): Promise<T> {
  const parentContext = options.carrier
    ? propagation.extract(context.active(), options.carrier, headerGetter)
    : context.active();

  return tracer.startActiveSpan(
    operation,
    {
      attributes: toSpanAttributes(options.attributes),
      kind: options.kind ?? SpanKind.INTERNAL,
    },
    parentContext,
    async span => {
      const startedAt = performance.now();

      try {
        const result = await callback(span);
        span.setStatus({ code: SpanStatusCode.OK });
        return result;
      } catch (error) {
        const failure = describeFailure(error);
        span.setAttribute('error.type', failure.errorClass);
        span.setAttribute('error.message_template', failure.messageTemplate);
        span.setStatus({ code: SpanStatusCode.ERROR, message: failure.messageTemplate });
        span.addEvent('releaseguard.error', {
          'error.message_template': failure.messageTemplate,
          'error.type': failure.errorClass,
          'http.response.status_code': failure.httpStatusCode,
        });
        reportFailure({
          durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
          error,
          operation,
          release: options.errorContext,
          span,
        });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

export function injectTraceContext(headers: Record<string, string>): void {
  propagation.inject(context.active(), headers, headerSetter);
}

export function releaseTelemetryAttributes(context: ReleaseTelemetryContext): TelemetryAttributes {
  return {
    ...(context.releaseId ? { 'releaseguard.release_id': context.releaseId } : {}),
    ...(context.channel ? { 'releaseguard.channel': context.channel } : {}),
    ...(context.generation !== undefined
      ? { 'releaseguard.generation': String(context.generation) }
      : {}),
  };
}

export function setTelemetryAttributes(span: Span, attributes: TelemetryAttributes): void {
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) {
      span.setAttribute(key, value);
    }
  }
}

export function describeFailure(
  error: unknown,
): Omit<ReportableErrorLog, 'durationMs' | 'operation'> {
  const httpStatusCode = httpStatusFromError(error);
  const errorClass = safeErrorClass(error);

  return {
    errorClass,
    httpStatusCode,
    messageTemplate:
      errorClass === 'BadGatewayException'
        ? 'A dependent service request failed.'
        : httpStatusCode >= 400 && httpStatusCode < 500
          ? 'The request was rejected by service validation.'
          : 'The service could not complete the request.',
  };
}

function reportFailure(failure: ReportableFailure): void {
  if (!activeRuntime) {
    return;
  }

  const safeFailure = describeFailure(failure.error);
  const traceId = failure.span.spanContext().traceId;
  const logger = logs.getLogger(`${activeRuntime.config.serviceName}.error-reporter`);
  const attributes: TelemetryAttributes = {
    'error.message_template': safeFailure.messageTemplate,
    'error.type': safeFailure.errorClass,
    'http.response.status_code': safeFailure.httpStatusCode,
    'releaseguard.duration_ms': failure.durationMs,
    'releaseguard.operation': failure.operation,
    ...(failure.release ? releaseTelemetryAttributes(failure.release) : {}),
    ...(traceId ? { trace_id: traceId } : {}),
  };

  logger.emit({
    attributes: toSpanAttributes(attributes),
    body: 'Reportable request failure.',
    context: context.active(),
    severityNumber: SeverityNumber.ERROR,
    severityText: 'ERROR',
  });

  if (!activeServiceLogger) {
    return;
  }

  logReportableError(activeServiceLogger, {
    durationMs: failure.durationMs,
    errorClass: safeFailure.errorClass,
    httpStatusCode: safeFailure.httpStatusCode,
    messageTemplate: safeFailure.messageTemplate,
    operation: failure.operation,
    ...(failure.release?.releaseId ? { releaseId: failure.release.releaseId } : {}),
    traceId,
  });
}

function parseBoolean(value: string | undefined, name: string, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') {
    return fallback;
  }

  if (value === 'true') {
    return true;
  }

  if (value === 'false') {
    return false;
  }

  throw new Error(`${name} must be true or false.`);
}

function normalizeOtlpEndpoint(value: string): string {
  try {
    return new URL(value).toString().replace(/\/$/, '');
  } catch {
    throw new Error('OTEL_EXPORTER_OTLP_ENDPOINT must be an absolute URL.');
  }
}

function otlpSignalUrl(endpoint: string, signal: 'logs' | 'traces'): string {
  return `${endpoint}/v1/${signal}`;
}

function toSpanAttributes(
  attributes: TelemetryAttributes | undefined,
): Record<string, TelemetryAttributeValue> {
  return Object.fromEntries(
    Object.entries(attributes ?? {}).filter((entry): entry is [string, TelemetryAttributeValue] => {
      return entry[1] !== undefined;
    }),
  );
}

function safeErrorClass(error: unknown): string {
  const candidate =
    error instanceof Error
      ? error.name
      : typeof error === 'object' && error !== null && 'constructor' in error
        ? (error.constructor as { name?: unknown }).name
        : undefined;

  return typeof candidate === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(candidate)
    ? candidate
    : 'UnknownError';
}

function httpStatusFromError(error: unknown): number {
  if (
    typeof error === 'object' &&
    error !== null &&
    'getStatus' in error &&
    typeof error.getStatus === 'function'
  ) {
    try {
      const status = error.getStatus();

      if (Number.isInteger(status) && status >= 400 && status <= 599) {
        return status;
      }
    } catch {
      // Error reporting must never replace the original request failure.
    }
  }

  return 500;
}
