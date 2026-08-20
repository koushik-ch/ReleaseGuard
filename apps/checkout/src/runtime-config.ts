import { parseTelemetryConfig, type TelemetryConfig } from '@releaseguard/telemetry';

export type CheckoutScenario = 'good' | 'warning' | 'bad';

export interface CheckoutConfig {
  inventoryUrl: string;
  internalRoutingToken: string;
  port: number;
  scenario: CheckoutScenario;
  serviceVersion: string;
  telemetry: TelemetryConfig;
}

function requiredValue(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]?.trim();

  if (!value) {
    throw new Error(`${name} must be set.`);
  }

  return value;
}

function parsePort(value: string | undefined): number {
  const port = Number(value ?? 8081);

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be a valid TCP port.');
  }

  return port;
}

function parseScenario(value: string | undefined): CheckoutScenario {
  if (value === 'good' || value === 'warning' || value === 'bad') {
    return value;
  }

  throw new Error('CHECKOUT_SCENARIO must be good, warning, or bad.');
}

export function parseCheckoutConfig(environment = process.env): CheckoutConfig {
  let inventoryUrl: string;

  try {
    inventoryUrl = new URL(requiredValue(environment, 'INVENTORY_URL'))
      .toString()
      .replace(/\/$/, '');
  } catch {
    throw new Error('INVENTORY_URL must be an absolute URL.');
  }

  const serviceVersion = requiredValue(environment, 'SERVICE_VERSION');

  return {
    inventoryUrl,
    internalRoutingToken: requiredValue(environment, 'ROUTING_INTERNAL_TOKEN'),
    port: parsePort(environment.PORT),
    scenario: parseScenario(environment.CHECKOUT_SCENARIO),
    serviceVersion,
    telemetry: parseTelemetryConfig('checkout-service', serviceVersion, environment),
  };
}
