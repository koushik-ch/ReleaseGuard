export type ReleaseChannel = 'stable' | 'canary';

export interface RoutingSnapshot {
  releaseId: string | null;
  generation: number;
  candidateVersion: string;
  stablePercentage: number;
  canaryPercentage: number;
}

export interface TrafficUpdateCommand {
  releaseId: string;
  expectedGeneration: number;
  expectedCandidateVersion: string;
  stablePercentage: number;
  canaryPercentage: number;
}

export class StaleDeploymentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleDeploymentError';
  }
}

export class InvalidTrafficConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTrafficConfigurationError';
  }
}

export class RoutingState {
  private current: RoutingSnapshot;

  constructor(initialState: RoutingSnapshot) {
    this.assertTrafficPercentages(initialState.stablePercentage, initialState.canaryPercentage);

    if (!Number.isInteger(initialState.generation) || initialState.generation < 0) {
      throw new InvalidTrafficConfigurationError(
        'Initial generation must be a non-negative integer.',
      );
    }

    if (initialState.candidateVersion.trim().length === 0) {
      throw new InvalidTrafficConfigurationError('Candidate version is required.');
    }

    this.current = { ...initialState };
  }

  snapshot(): RoutingSnapshot {
    return { ...this.current };
  }

  selectChannel(random = Math.random): ReleaseChannel {
    const value = random();

    if (!Number.isFinite(value) || value < 0 || value >= 1) {
      throw new RangeError('Routing random source must return a value in [0, 1).');
    }

    return value * 100 < this.current.canaryPercentage ? 'canary' : 'stable';
  }

  update(command: TrafficUpdateCommand): RoutingSnapshot {
    this.assertTrafficPercentages(command.stablePercentage, command.canaryPercentage);

    if (!Number.isInteger(command.expectedGeneration) || command.expectedGeneration < 0) {
      throw new InvalidTrafficConfigurationError(
        'Expected generation must be a non-negative integer.',
      );
    }

    if (command.releaseId.trim().length === 0) {
      throw new InvalidTrafficConfigurationError('Release ID is required.');
    }

    if (command.expectedGeneration !== this.current.generation) {
      throw new StaleDeploymentError(
        `Expected generation ${command.expectedGeneration}, current generation is ${this.current.generation}.`,
      );
    }

    if (command.expectedCandidateVersion !== this.current.candidateVersion) {
      throw new StaleDeploymentError(
        `Expected candidate ${command.expectedCandidateVersion}, active candidate is ${this.current.candidateVersion}.`,
      );
    }

    this.current = {
      releaseId: command.releaseId,
      generation: this.current.generation + 1,
      candidateVersion: this.current.candidateVersion,
      stablePercentage: command.stablePercentage,
      canaryPercentage: command.canaryPercentage,
    };

    return this.snapshot();
  }

  private assertTrafficPercentages(stablePercentage: number, canaryPercentage: number): void {
    if (
      !Number.isInteger(stablePercentage) ||
      !Number.isInteger(canaryPercentage) ||
      stablePercentage < 0 ||
      canaryPercentage < 0 ||
      stablePercentage > 100 ||
      canaryPercentage > 100 ||
      stablePercentage + canaryPercentage !== 100
    ) {
      throw new InvalidTrafficConfigurationError(
        'Stable and canary traffic must be integer percentages that sum to 100.',
      );
    }
  }
}
