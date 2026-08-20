import { describe, expect, it } from 'vitest';

import {
  assertReleaseTransition,
  canTransitionRelease,
  fingerprintReleaseCommand,
  type CreateReleaseCommand,
  terminalReleaseStatuses,
} from './index.js';

const release: CreateReleaseCommand = {
  service: 'checkout-service',
  baselineVersion: 'v1.0.0',
  candidateVersion: 'v2.0.0',
  baselineImageDigest: 'sha256:baseline',
  candidateImageDigest: 'sha256:candidate',
  commitSha: 'a'.repeat(40),
  deploymentGeneration: 7,
  canaryPercentage: 10,
  analysisWindowSeconds: 300,
  policyVersion: '2026-08-16',
  policySnapshot: { minSamples: 100, thresholds: { errorRate: 0.02 } },
  changeSummary: 'Use bounded cache retries.',
  jenkinsBuildNumber: '42',
  jenkinsBuildUrl: 'https://jenkins.example.test/job/release/42/',
};

describe('release state machine', () => {
  it('allows the intended forward rollout path', () => {
    const allowedTransitions = [
      ['CREATED', 'CANARY_DEPLOYING'],
      ['CANARY_DEPLOYING', 'WARMING_UP'],
      ['WARMING_UP', 'COLLECTING'],
      ['COLLECTING', 'ANALYSIS_QUEUED'],
      ['ANALYSIS_QUEUED', 'ANALYZING'],
      ['ANALYZING', 'REPORT_READY'],
      ['REPORT_READY', 'PROMOTING'],
      ['REPORT_READY', 'AWAITING_APPROVAL'],
      ['REPORT_READY', 'ROLLING_BACK'],
      ['AWAITING_APPROVAL', 'PROMOTING'],
      ['AWAITING_APPROVAL', 'ROLLING_BACK'],
      ['PROMOTING', 'PROMOTED'],
      ['ROLLING_BACK', 'ROLLED_BACK'],
    ] as const;

    for (const [current, next] of allowedTransitions) {
      expect(canTransitionRelease(current, next)).toBe(true);
    }
  });

  it('allows an emergency rollback from every non-terminal phase', () => {
    for (const status of [
      'CREATED',
      'CANARY_DEPLOYING',
      'WARMING_UP',
      'COLLECTING',
      'ANALYSIS_QUEUED',
      'ANALYZING',
      'REPORT_READY',
      'AWAITING_APPROVAL',
      'PROMOTING',
    ] as const) {
      expect(canTransitionRelease(status, 'ROLLING_BACK')).toBe(true);
    }
  });

  it('allows failure from every non-terminal state', () => {
    for (const status of [
      'CREATED',
      'CANARY_DEPLOYING',
      'WARMING_UP',
      'COLLECTING',
      'ANALYSIS_QUEUED',
      'ANALYZING',
      'REPORT_READY',
      'AWAITING_APPROVAL',
      'PROMOTING',
      'ROLLING_BACK',
    ] as const) {
      expect(canTransitionRelease(status, 'FAILED')).toBe(true);
    }
  });

  it('rejects skipping workflow stages and changing a terminal release', () => {
    expect(() => assertReleaseTransition('CREATED', 'COLLECTING')).toThrow('CREATED to COLLECTING');

    for (const terminal of terminalReleaseStatuses) {
      expect(canTransitionRelease(terminal, 'FAILED')).toBe(false);
    }
  });
});

describe('release command fingerprint', () => {
  it('is stable across JSON object key order and changes with the command', () => {
    const reordered: CreateReleaseCommand = {
      ...release,
      policySnapshot: { thresholds: { errorRate: 0.02 }, minSamples: 100 },
    };

    expect(fingerprintReleaseCommand(release)).toBe(fingerprintReleaseCommand(reordered));
    expect(fingerprintReleaseCommand(release)).not.toBe(
      fingerprintReleaseCommand({ ...release, candidateVersion: 'v2.0.1' }),
    );
  });
});
