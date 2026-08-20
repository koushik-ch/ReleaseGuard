import { describe, expect, it } from 'vitest';

import { checkoutScenarioProfile } from './scenario.js';

describe('checkout scenario profiles', () => {
  it('keeps the good, warning, and bad demonstrations behaviorally distinct', () => {
    expect(checkoutScenarioProfile('good')).toEqual({
      additionalDelayMs: 0,
      usesSequentialInventoryLookup: false,
    });
    expect(checkoutScenarioProfile('warning')).toEqual({
      additionalDelayMs: 90,
      usesSequentialInventoryLookup: false,
    });
    expect(checkoutScenarioProfile('bad')).toEqual({
      additionalDelayMs: 600,
      usesSequentialInventoryLookup: true,
    });
  });
});
