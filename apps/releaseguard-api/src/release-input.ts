import {
  deploymentActions,
  releaseStatuses,
  type CreateReleaseCommand,
  type DeploymentConfirmation,
  type JsonValue,
  type ReleaseStatus,
} from '@releaseguard/domain';
import { z } from 'zod';

const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/, 'must be a SHA-256 image digest');
// CI supplies a real Git SHA. A fresh local workspace may intentionally have
// no first commit yet, so the demo runner records an explicit local-image
// identity derived from the immutable candidate image digest instead.
const sourceReferenceSchema = z
  .string()
  .regex(
    /^(?:[a-f0-9]{7,64}|local-image:[a-f0-9]{64})$/,
    'must be a Git commit SHA or local-image:<candidate image SHA-256>',
  );

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

export const createReleaseSchema: z.ZodType<CreateReleaseCommand> = z.object({
  service: z.string().trim().min(1).max(128),
  baselineVersion: z.string().trim().min(1).max(128),
  candidateVersion: z.string().trim().min(1).max(128),
  baselineImageDigest: digestSchema,
  candidateImageDigest: digestSchema,
  commitSha: sourceReferenceSchema,
  deploymentGeneration: z.number().int().nonnegative(),
  canaryPercentage: z.number().int().min(1).max(100),
  analysisWindowSeconds: z.number().int().min(30).max(86_400),
  policyVersion: z.string().trim().min(1).max(128),
  policySnapshot: jsonValueSchema,
  changeSummary: z.string().trim().min(1).max(20_000),
  scenario: z.enum(['good', 'warning', 'bad']).optional(),
  jenkinsBuildNumber: z.string().trim().min(1).max(128),
  jenkinsBuildUrl: z.url().max(2_000),
});

export const transitionReleaseSchema = z.object({
  expectedStatus: z.enum(releaseStatuses),
  nextStatus: z.enum(releaseStatuses),
});

export const deploymentConfirmationSchema: z.ZodType<DeploymentConfirmation> = z.object({
  action: z.enum(deploymentActions),
  candidateVersion: z.string().trim().min(1).max(128),
  confirmedGeneration: z.number().int().nonnegative(),
  expectedGeneration: z.number().int().nonnegative(),
  stablePercentage: z.number().int().min(0).max(100),
  canaryPercentage: z.number().int().min(0).max(100),
});

export interface TransitionReleaseCommand {
  readonly expectedStatus: ReleaseStatus;
  readonly nextStatus: ReleaseStatus;
}
