import pino, { type Logger } from 'pino';

export const SENSITIVE_LOG_PATHS = [
  'authorization',
  'cookie',
  'headers.authorization',
  'headers.cookie',
  'req.headers.authorization',
  'req.headers.cookie',
  'request.headers.authorization',
  'request.headers.cookie',
  'body',
  'request.body',
  'response.body',
] as const;

export interface ServiceLoggerOptions {
  serviceName: string;
  serviceVersion: string;
  level?: string;
}

/**
 * Only fields deliberately selected by the telemetry reporter can be written
 * for a request failure. Do not add raw errors, headers, bodies, or user input.
 */
export interface ReportableErrorLog {
  durationMs: number;
  errorClass: string;
  httpStatusCode: number;
  messageTemplate: string;
  operation: string;
  releaseId?: string;
  traceId?: string;
}

export function createServiceLogger(options: ServiceLoggerOptions): Logger {
  return pino({
    base: {
      service: options.serviceName,
      service_version: options.serviceVersion,
    },
    level: options.level ?? 'info',
    redact: {
      censor: '[REDACTED]',
      paths: [...SENSITIVE_LOG_PATHS],
    },
  });
}

export function logReportableError(logger: Logger, error: ReportableErrorLog): void {
  logger.error(
    {
      duration_ms: error.durationMs,
      error_class: error.errorClass,
      http_response_status_code: error.httpStatusCode,
      message_template: error.messageTemplate,
      operation: error.operation,
      ...(error.releaseId ? { release_id: error.releaseId } : {}),
      ...(error.traceId ? { trace_id: error.traceId } : {}),
    },
    'reportable request failure',
  );
}
