import type { CheckoutScenario } from './runtime-config.js';

export interface CheckoutScenarioProfile {
  readonly additionalDelayMs: number;
  readonly usesSequentialInventoryLookup: boolean;
}

/**
 * These profiles are selected while building the candidate image. They make
 * the local good/warning/bad demonstrations deterministic without allowing a
 * traffic generator or policy input to choose its own expected verdict.
 */
export const checkoutScenarioProfiles: Readonly<Record<CheckoutScenario, CheckoutScenarioProfile>> =
  Object.freeze({
    bad: { additionalDelayMs: 600, usesSequentialInventoryLookup: true },
    good: { additionalDelayMs: 0, usesSequentialInventoryLookup: false },
    warning: { additionalDelayMs: 90, usesSequentialInventoryLookup: false },
  });

export function checkoutScenarioProfile(scenario: CheckoutScenario): CheckoutScenarioProfile {
  return checkoutScenarioProfiles[scenario];
}
