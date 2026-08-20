import { parseTelemetryConfig, type TelemetryConfig } from '@releaseguard/telemetry';

import type { RoutingSnapshot } from './routing-state.js';

export interface GatewayConfig {
  port: number;
  adminToken: string;
  internalRoutingToken: string;
  stableUrl: string;
  canaryUrl: string;
  serviceVersion: string;
  telemetry: TelemetryConfig;
  initialRouting: RoutingSnapshot;
}

function requiredValue(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]?.trim();

  if (!value) {
    throw new Error(`${name} must be set.`);
  }

  return value;
}

function parsePort(value: string | undefined, name: string, fallback: number): number {
  const parsed = Number(value ?? fallback);

  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error(`${name} must be a valid TCP port.`);
  }

  return parsed;
}

function parseGeneration(value: string | undefined): number {
  const parsed = Number(value ?? 0);

  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error('GATEWAY_INITIAL_GENERATION must be a non-negative integer.');
  }

  return parsed;
}

function normalizeUrl(value: string, name: string): string {
  try {
    const url = new URL(value);
    return url.toString().replace(/\/$/, '');
  } catch {
    throw new Error(`${name} must be an absolute URL.`);
  }
}

export function parseGatewayConfig(environment = process.env): GatewayConfig {
  const serviceVersion = requiredValue(environment, 'GATEWAY_SERVICE_VERSION');

  return {
    port: parsePort(environment.PORT, 'PORT', 8080),
    adminToken: requiredValue(environment, 'GATEWAY_ADMIN_TOKEN'),
    internalRoutingToken: requiredValue(environment, 'ROUTING_INTERNAL_TOKEN'),
    stableUrl: normalizeUrl(
      requiredValue(environment, 'CHECKOUT_STABLE_URL'),
      'CHECKOUT_STABLE_URL',
    ),
    canaryUrl: normalizeUrl(
      requiredValue(environment, 'CHECKOUT_CANARY_URL'),
      'CHECKOUT_CANARY_URL',
    ),
    serviceVersion,
    telemetry: parseTelemetryConfig('gateway', serviceVersion, environment),
    initialRouting: {
      releaseId: environment.GATEWAY_INITIAL_RELEASE_ID?.trim() || null,
      generation: parseGeneration(environment.GATEWAY_INITIAL_GENERATION),
      candidateVersion: requiredValue(environment, 'CANDIDATE_VERSION'),
      stablePercentage: 100,
      canaryPercentage: 0,
    },
  };
}
