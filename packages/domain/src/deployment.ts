import type { ReleaseStatus } from './index.js';

export const deploymentActions = [
  'CANARY_STARTED',
  'PROMOTION_CONFIRMED',
  'ROLLBACK_CONFIRMED',
] as const;

export type DeploymentAction = (typeof deploymentActions)[number];

export interface DeploymentConfirmation {
  readonly action: DeploymentAction;
  readonly candidateVersion: string;
  readonly confirmedGeneration: number;
  readonly expectedGeneration: number;
  readonly stablePercentage: number;
  readonly canaryPercentage: number;
}

export interface DeploymentConfirmationOutcome {
  readonly requiredReleaseStatus: ReleaseStatus;
  readonly terminalReleaseStatus: ReleaseStatus | null;
}

export class InvalidDeploymentConfirmationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidDeploymentConfirmationError';
  }
}

/**
 * Validates a gateway acknowledgement supplied by Jenkins. ReleaseGuard never
 * sends the traffic mutation; it only records a confirmation whose state,
 * generation, and weights match the bounded action being finalized.
 */
export function assertDeploymentConfirmation(
  confirmation: DeploymentConfirmation,
  releaseStatus: ReleaseStatus,
): DeploymentConfirmationOutcome {
  if (
    !Number.isInteger(confirmation.expectedGeneration) ||
    confirmation.expectedGeneration < 0 ||
    !Number.isInteger(confirmation.confirmedGeneration) ||
    confirmation.confirmedGeneration !== confirmation.expectedGeneration + 1
  ) {
    throw new InvalidDeploymentConfirmationError(
      'A gateway confirmation must advance the generation by exactly one.',
    );
  }

  if (confirmation.candidateVersion.trim().length === 0) {
    throw new InvalidDeploymentConfirmationError('Candidate version is required.');
  }

  const expected = expectedOutcome(confirmation.action);

  if (
    confirmation.stablePercentage !== expected.stablePercentage ||
    confirmation.canaryPercentage !== expected.canaryPercentage
  ) {
    throw new InvalidDeploymentConfirmationError(
      `${confirmation.action} requires ${expected.stablePercentage}/${expected.canaryPercentage} stable/canary traffic.`,
    );
  }

  if (releaseStatus !== expected.requiredReleaseStatus) {
    throw new InvalidDeploymentConfirmationError(
      `${confirmation.action} requires release status ${expected.requiredReleaseStatus}, received ${releaseStatus}.`,
    );
  }

  return {
    requiredReleaseStatus: expected.requiredReleaseStatus,
    terminalReleaseStatus: expected.terminalReleaseStatus,
  };
}

function expectedOutcome(action: DeploymentAction): {
  readonly canaryPercentage: number;
  readonly requiredReleaseStatus: ReleaseStatus;
  readonly stablePercentage: number;
  readonly terminalReleaseStatus: ReleaseStatus | null;
} {
  switch (action) {
    case 'CANARY_STARTED':
      return {
        canaryPercentage: 20,
        requiredReleaseStatus: 'COLLECTING',
        stablePercentage: 80,
        terminalReleaseStatus: null,
      };
    case 'PROMOTION_CONFIRMED':
      return {
        canaryPercentage: 100,
        requiredReleaseStatus: 'PROMOTING',
        stablePercentage: 0,
        terminalReleaseStatus: 'PROMOTED',
      };
    case 'ROLLBACK_CONFIRMED':
      return {
        canaryPercentage: 0,
        requiredReleaseStatus: 'ROLLING_BACK',
        stablePercentage: 100,
        terminalReleaseStatus: 'ROLLED_BACK',
      };
  }
}
