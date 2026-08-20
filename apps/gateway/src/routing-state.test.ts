import { describe, expect, it } from 'vitest';

import {
  InvalidTrafficConfigurationError,
  RoutingState,
  StaleDeploymentError,
} from './routing-state.js';

describe('RoutingState', () => {
  const createState = () =>
    new RoutingState({
      releaseId: null,
      generation: 4,
      candidateVersion: 'v2.0.0-bad',
      stablePercentage: 100,
      canaryPercentage: 0,
    });

  it('routes according to the active canary percentage', () => {
    const state = createState();

    expect(state.selectChannel(() => 0.01)).toBe('stable');

    state.update({
      releaseId: '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2',
      expectedGeneration: 4,
      expectedCandidateVersion: 'v2.0.0-bad',
      stablePercentage: 80,
      canaryPercentage: 20,
    });

    expect(state.selectChannel(() => 0.19)).toBe('canary');
    expect(state.selectChannel(() => 0.2)).toBe('stable');
  });

  it('increments the generation after an accepted update', () => {
    const state = createState();

    const snapshot = state.update({
      releaseId: '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2',
      expectedGeneration: 4,
      expectedCandidateVersion: 'v2.0.0-bad',
      stablePercentage: 80,
      canaryPercentage: 20,
    });

    expect(snapshot).toMatchObject({
      generation: 5,
      stablePercentage: 80,
      canaryPercentage: 20,
    });
  });

  it('rejects a stale deployment generation', () => {
    const state = createState();

    expect(() =>
      state.update({
        releaseId: '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2',
        expectedGeneration: 3,
        expectedCandidateVersion: 'v2.0.0-bad',
        stablePercentage: 80,
        canaryPercentage: 20,
      }),
    ).toThrow(StaleDeploymentError);
  });

  it('rejects a candidate version that does not match the running canary', () => {
    const state = createState();

    expect(() =>
      state.update({
        releaseId: '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2',
        expectedGeneration: 4,
        expectedCandidateVersion: 'v3.0.0',
        stablePercentage: 80,
        canaryPercentage: 20,
      }),
    ).toThrow(StaleDeploymentError);
  });

  it('rejects invalid traffic percentages', () => {
    const state = createState();

    expect(() =>
      state.update({
        releaseId: '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2',
        expectedGeneration: 4,
        expectedCandidateVersion: 'v2.0.0-bad',
        stablePercentage: 85,
        canaryPercentage: 20,
      }),
    ).toThrow(InvalidTrafficConfigurationError);
  });
});
