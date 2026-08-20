import { describe, expect, it } from 'vitest';
import { demoV1Policy } from '@releaseguard/domain';

import { createReleaseSchema, deploymentConfirmationSchema } from './release-input.js';

const validCommand = {
  service: 'checkout-service',
  baselineVersion: 'v1.0.0',
  candidateVersion: 'v2.0.0',
  baselineImageDigest: `sha256:${'a'.repeat(64)}`,
  candidateImageDigest: `sha256:${'b'.repeat(64)}`,
  commitSha: 'c'.repeat(40),
  deploymentGeneration: 4,
  canaryPercentage: 10,
  analysisWindowSeconds: 300,
  policyVersion: demoV1Policy.version,
  policySnapshot: { ...demoV1Policy },
  changeSummary: 'Bound cache retries.',
  jenkinsBuildNumber: '26',
  jenkinsBuildUrl: 'https://jenkins.example.test/job/release/26/',
};

describe('create release input', () => {
  it('accepts an immutable release identity', () => {
    expect(createReleaseSchema.parse(validCommand)).toMatchObject(validCommand);
  });

  it('requires a digest rather than a mutable image tag', () => {
    expect(
      createReleaseSchema.safeParse({ ...validCommand, candidateImageDigest: 'v2.0.0' }).success,
    ).toBe(false);
  });

  it('permits an explicit candidate-image identity only for a commitless local demo', () => {
    expect(
      createReleaseSchema.parse({
        ...validCommand,
        commitSha: `local-image:${'c'.repeat(64)}`,
      }).commitSha,
    ).toBe(`local-image:${'c'.repeat(64)}`);
    expect(
      createReleaseSchema.safeParse({ ...validCommand, commitSha: 'local-uncommitted-worktree' })
        .success,
    ).toBe(false);
  });

  it('accepts only bounded Jenkins deployment confirmation input', () => {
    expect(
      deploymentConfirmationSchema.parse({
        action: 'PROMOTION_CONFIRMED',
        candidateVersion: 'v2.0.0-good',
        confirmedGeneration: 8,
        expectedGeneration: 7,
        stablePercentage: 0,
        canaryPercentage: 100,
      }),
    ).toMatchObject({ action: 'PROMOTION_CONFIRMED', confirmedGeneration: 8 });
    expect(
      deploymentConfirmationSchema.safeParse({
        action: 'PROMOTION_CONFIRMED',
        candidateVersion: 'v2.0.0-good',
        confirmedGeneration: 8,
        expectedGeneration: 7,
        stablePercentage: 0,
        canaryPercentage: 101,
      }).success,
    ).toBe(false);
  });
});
