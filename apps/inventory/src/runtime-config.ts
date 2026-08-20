import { parseTelemetryConfig, type TelemetryConfig } from '@releaseguard/telemetry';

export interface InventoryConfig {
  delayMs: number;
  port: number;
  serviceVersion: string;
  telemetry: TelemetryConfig;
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

export function parseInventoryConfig(environment = process.env): InventoryConfig {
  const serviceVersion = environment.SERVICE_VERSION?.trim();

  if (!serviceVersion) {
    throw new Error('SERVICE_VERSION must be set.');
  }

  return {
    delayMs: parseInteger(environment.INVENTORY_DELAY_MS, 'INVENTORY_DELAY_MS', 15, 0, 5_000),
    port: parseInteger(environment.PORT, 'PORT', 8082, 1, 65_535),
    serviceVersion,
    telemetry: parseTelemetryConfig('inventory-service', serviceVersion, environment),
  };
}
