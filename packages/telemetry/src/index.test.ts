import { describe, expect, it } from 'vitest';

import { describeFailure, parseTelemetryConfig, releaseTelemetryAttributes } from './index.js';

class ClientInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClientInputError';
  }

  getStatus(): number {
    return 400;
  }
}

class BadGatewayException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadGatewayException';
  }

  getStatus(): number {
    return 502;
  }
}

describe('telemetry contract helpers', () => {
  it('creates explicit resources without accepting an invalid endpoint', () => {
    expect(
      parseTelemetryConfig('checkout-service', 'v2.0.0', {
        DEPLOYMENT_ENVIRONMENT: 'demo',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
        RELEASEGUARD_INSTANCE_ID: 'checkout-canary',
        TELEMETRY_ENABLED: 'true',
      }),
    ).toMatchObject({
      enabled: true,
      environment: 'demo',
      instanceId: 'checkout-canary',
      otlpEndpoint: 'http://collector:4318',
      serviceName: 'checkout-service',
      serviceVersion: 'v2.0.0',
    });

    expect(() =>
      parseTelemetryConfig('checkout-service', 'v2.0.0', {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'collector-without-scheme',
      }),
    ).toThrow('OTEL_EXPORTER_OTLP_ENDPOINT must be an absolute URL.');
  });

  it('uses only safe fixed templates when classifying errors', () => {
    expect(describeFailure(new ClientInputError('customer@example.com'))).toEqual({
      errorClass: 'ClientInputError',
      httpStatusCode: 400,
      messageTemplate: 'The request was rejected by service validation.',
    });
    expect(describeFailure(new BadGatewayException('Bearer secret-token'))).toEqual({
      errorClass: 'BadGatewayException',
      httpStatusCode: 502,
      messageTemplate: 'A dependent service request failed.',
    });
  });

  it('adds release metadata only when it is present', () => {
    expect(
      releaseTelemetryAttributes({
        channel: 'canary',
        generation: 3,
        releaseId: 'e5eefb09-524d-43df-81d5-f2a7ec724e84',
      }),
    ).toEqual({
      'releaseguard.channel': 'canary',
      'releaseguard.generation': '3',
      'releaseguard.release_id': 'e5eefb09-524d-43df-81d5-f2a7ec724e84',
    });
    expect(releaseTelemetryAttributes({})).toEqual({});
  });
});
