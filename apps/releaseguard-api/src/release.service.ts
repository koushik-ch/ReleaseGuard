import type {
  CreateReleaseCommand,
  DeploymentConfirmation,
  ReleaseStatus,
} from '@releaseguard/domain';

import type {
  AnalysisReportLookup,
  CreateReleaseResult,
  DeploymentConfirmationResult,
  ReleaseLeaseRecord,
  ReleaseRecord,
  ReleaseRepository,
} from './release.repository.js';

/** A narrow application layer so future jobs use the same guarded commands. */
export class ReleaseService {
  public constructor(private readonly repository: ReleaseRepository) {}

  create(command: CreateReleaseCommand, idempotencyKey: string): Promise<CreateReleaseResult> {
    return this.repository.createRelease(command, idempotencyKey);
  }

  get(releaseId: string): Promise<ReleaseRecord> {
    return this.repository.findRelease(releaseId);
  }

  getAnalysisReport(releaseId: string): Promise<AnalysisReportLookup> {
    return this.repository.findAnalysisReport(releaseId);
  }

  confirmDeployment(
    releaseId: string,
    confirmation: DeploymentConfirmation,
  ): Promise<DeploymentConfirmationResult> {
    return this.repository.confirmDeployment(releaseId, confirmation);
  }

  transition(
    releaseId: string,
    expectedStatus: ReleaseStatus,
    nextStatus: ReleaseStatus,
  ): Promise<ReleaseRecord> {
    return this.repository.transitionRelease(releaseId, expectedStatus, nextStatus);
  }

  renewLease(releaseId: string, token: string): Promise<ReleaseLeaseRecord> {
    return this.repository.renewLease(releaseId, token);
  }
}
