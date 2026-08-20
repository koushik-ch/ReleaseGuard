import { describe, expect, it } from 'vitest';

import {
  assertDeploymentConfirmation,
  InvalidDeploymentConfirmationError,
  type DeploymentConfirmation,
} from './deployment.js';

const canaryConfirmation: DeploymentConfirmation = {
  action: 'CANARY_STARTED',
  candidateVersion: 'v2.0.0-bad',
  confirmedGeneration: 8,
  expectedGeneration: 7,
  stablePercentage: 80,
  canaryPercentage: 20,
};

describe('deployment confirmation contract', () => {
  it('allows only the exact traffic confirmation for each release phase', () => {
    expect(assertDeploymentConfirmation(canaryConfirmation, 'COLLECTING')).toMatchObject({
      terminalReleaseStatus: null,
    });
    expect(
      assertDeploymentConfirmation(
        {
          ...canaryConfirmation,
          action: 'PROMOTION_CONFIRMED',
          canaryPercentage: 100,
          stablePercentage: 0,
        },
        'PROMOTING',
      ),
    ).toMatchObject({ terminalReleaseStatus: 'PROMOTED' });
    expect(
      assertDeploymentConfirmation(
        {
          ...canaryConfirmation,
          action: 'ROLLBACK_CONFIRMED',
          canaryPercentage: 0,
          stablePercentage: 100,
        },
        'ROLLING_BACK',
      ),
    ).toMatchObject({ terminalReleaseStatus: 'ROLLED_BACK' });
  });

  it('rejects stale generations, mismatched traffic, and an invalid release phase', () => {
    expect(() =>
      assertDeploymentConfirmation(
        { ...canaryConfirmation, confirmedGeneration: canaryConfirmation.expectedGeneration },
        'COLLECTING',
      ),
    ).toThrow(InvalidDeploymentConfirmationError);
    expect(() =>
      assertDeploymentConfirmation({ ...canaryConfirmation, stablePercentage: 100 }, 'COLLECTING'),
    ).toThrow(InvalidDeploymentConfirmationError);
    expect(() => assertDeploymentConfirmation(canaryConfirmation, 'WARMING_UP')).toThrow(
      InvalidDeploymentConfirmationError,
    );
  });
});
