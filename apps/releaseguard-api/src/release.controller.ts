import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import {
  InvalidPolicyInputError,
  InvalidReleaseTransitionError,
  parseReleasePolicy,
  type CreateReleaseCommand,
} from '@releaseguard/domain';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ANALYSIS_SERVICE, API_CONFIG, RELEASE_SERVICE } from './api.tokens.js';
import type { AnalysisRequestService } from './analysis-request.service.js';
import { AnalysisRequestNotReadyError } from './analysis-request.store.js';
import {
  IdempotencyKeyReuseError,
  DeploymentConfirmationConflictError,
  ReleaseIdentityConflictError,
  ReleaseLeaseHeldError,
  ReleaseLeaseLostError,
  ReleaseNotFoundError,
  ReleaseStateConflictError,
  type AnalysisReportLookup,
  type CreateReleaseResult,
  type DeploymentConfirmationResult,
  type DeploymentEventRecord,
  type ReleaseLeaseRecord,
  type ReleaseRecord,
} from './release.repository.js';
import {
  createReleaseSchema,
  deploymentConfirmationSchema,
  transitionReleaseSchema,
} from './release-input.js';
import type { ReleaseService } from './release.service.js';
import type { ApiConfig } from './runtime-config.js';

const releaseIdSchema = z.uuid();
const idempotencyKeySchema = z.string().trim().min(16).max(256);
const leaseTokenSchema = z.uuid();

@Controller('v1/releases')
export class ReleaseController {
  public constructor(
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(RELEASE_SERVICE) private readonly releases: ReleaseService,
    @Inject(ANALYSIS_SERVICE) private readonly analyses: AnalysisRequestService,
  ) {}

  @Post()
  async create(
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
    @Body() body: unknown,
  ): Promise<FastifyReply> {
    this.assertJenkinsAuthorization(request);
    const command = parseBody(createReleaseSchema, body, 'Invalid release creation command.');
    assertReleasePolicy(command);
    const idempotencyKey = parseHeader(
      request.headers['idempotency-key'],
      idempotencyKeySchema,
      'Idempotency-Key must be 16 to 256 characters.',
    );

    try {
      const result = await this.releases.create(command, idempotencyKey);

      return reply.code(result.created ? 201 : 200).send(serializeCreateResult(result));
    } catch (error) {
      throw mapReleaseError(error);
    }
  }

  @Get(':releaseId')
  async get(
    @Req() request: FastifyRequest,
    @Param('releaseId') releaseId: string,
  ): Promise<unknown> {
    this.assertJenkinsAuthorization(request);
    const id = parseReleaseId(releaseId);

    try {
      return { release: serializeRelease(await this.releases.get(id)) };
    } catch (error) {
      throw mapReleaseError(error);
    }
  }

  @Get(':releaseId/report')
  async report(
    @Req() request: FastifyRequest,
    @Param('releaseId') releaseId: string,
  ): Promise<unknown> {
    this.assertJenkinsAuthorization(request);
    const id = parseReleaseId(releaseId);

    try {
      return serializeAnalysisReport(await this.releases.getAnalysisReport(id));
    } catch (error) {
      throw mapReleaseError(error);
    }
  }

  /** A deliberately static, read-only local demo view of the persisted report. */
  @Get(':releaseId/dashboard')
  async dashboard(
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
    @Param('releaseId') releaseId: string,
  ): Promise<FastifyReply> {
    this.assertJenkinsAuthorization(request);
    const id = parseReleaseId(releaseId);

    try {
      const report = await this.releases.getAnalysisReport(id);
      return reply.type('text/html; charset=utf-8').send(renderReadOnlyDashboard(report));
    } catch (error) {
      throw mapReleaseError(error);
    }
  }

  @Post(':releaseId/transitions')
  @HttpCode(200)
  async transition(
    @Req() request: FastifyRequest,
    @Param('releaseId') releaseId: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    this.assertJenkinsAuthorization(request);
    const id = parseReleaseId(releaseId);
    const command = parseBody(transitionReleaseSchema, body, 'Invalid release transition.');

    try {
      return {
        release: serializeRelease(
          await this.releases.transition(id, command.expectedStatus, command.nextStatus),
        ),
      };
    } catch (error) {
      throw mapReleaseError(error);
    }
  }

  @Post(':releaseId/analyses')
  async requestAnalysis(
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
    @Param('releaseId') releaseId: string,
  ): Promise<FastifyReply> {
    this.assertJenkinsAuthorization(request);
    const id = parseReleaseId(releaseId);

    try {
      const run = await this.analyses.request(id);

      return reply.code(run.created ? 201 : 200).send({
        analysisRun: {
          id: run.analysisRunId,
          queueJobId: run.queueJobId,
          releaseId: run.releaseId,
        },
        created: run.created,
      });
    } catch (error) {
      throw mapReleaseError(error);
    }
  }

  @Post(':releaseId/deployment-confirmations')
  async confirmDeployment(
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
    @Param('releaseId') releaseId: string,
    @Body() body: unknown,
  ): Promise<FastifyReply> {
    this.assertJenkinsAuthorization(request);
    const id = parseReleaseId(releaseId);
    const confirmation = parseBody(
      deploymentConfirmationSchema,
      body,
      'Invalid deployment confirmation.',
    );

    try {
      const result = await this.releases.confirmDeployment(id, confirmation);

      return reply.code(result.created ? 201 : 200).send(serializeDeploymentConfirmation(result));
    } catch (error) {
      throw mapReleaseError(error);
    }
  }

  @Post(':releaseId/lease/renewals')
  @HttpCode(200)
  async renewLease(
    @Req() request: FastifyRequest,
    @Param('releaseId') releaseId: string,
  ): Promise<unknown> {
    this.assertJenkinsAuthorization(request);
    const id = parseReleaseId(releaseId);
    const token = parseHeader(
      request.headers['x-releaseguard-lease-token'],
      leaseTokenSchema,
      'x-releaseguard-lease-token must be a UUID.',
    );

    try {
      return { lease: serializeLease(await this.releases.renewLease(id, token)) };
    } catch (error) {
      throw mapReleaseError(error);
    }
  }

  private assertJenkinsAuthorization(request: FastifyRequest): void {
    if (request.headers.authorization !== `Bearer ${this.config.jenkinsToken}`) {
      throw new UnauthorizedException('A valid Jenkins control-plane token is required.');
    }
  }
}

@Controller()
export class HealthController {
  @Get('health')
  health(): { service: string; status: 'ok' } {
    return { service: 'releaseguard-api', status: 'ok' };
  }
}

function parseBody<Output>(schema: z.ZodType<Output>, body: unknown, message: string): Output {
  const parsed = schema.safeParse(body);

  if (!parsed.success) {
    throw new BadRequestException({ issues: parsed.error.issues, message });
  }

  return parsed.data;
}

function parseHeader<Output>(
  value: string | string[] | undefined,
  schema: z.ZodType<Output>,
  message: string,
): Output {
  const parsed = schema.safeParse(typeof value === 'string' ? value : undefined);

  if (!parsed.success) {
    throw new BadRequestException({ issues: parsed.error.issues, message });
  }

  return parsed.data;
}

function parseReleaseId(value: string): string {
  const parsed = releaseIdSchema.safeParse(value);

  if (!parsed.success) {
    throw new BadRequestException({
      issues: parsed.error.issues,
      message: 'releaseId must be a UUID.',
    });
  }

  return parsed.data;
}

function mapReleaseError(error: unknown): Error {
  if (error instanceof ReleaseNotFoundError) {
    return new NotFoundException({ code: 'RELEASE_NOT_FOUND', message: error.message });
  }

  if (error instanceof ReleaseLeaseHeldError) {
    return new ConflictException({
      code: 'ACTIVE_RELEASE_LEASE',
      message: 'Another active release currently holds the service lease.',
      releaseId: error.releaseId,
      service: error.service,
      expiresAt: error.expiresAt.toISOString(),
    });
  }

  if (error instanceof AnalysisRequestNotReadyError) {
    return new ConflictException({ code: error.name, message: error.message });
  }

  if (error instanceof DeploymentConfirmationConflictError) {
    return new ConflictException({ code: error.name, message: error.message });
  }

  if (isReleaseConflict(error)) {
    return new ConflictException({ code: error.name, message: error.message });
  }

  if (error instanceof Error) {
    return error;
  }

  return new Error('Unexpected release control-plane failure.');
}

function assertReleasePolicy(command: CreateReleaseCommand): void {
  try {
    const policy = parseReleasePolicy(command.policySnapshot);

    if (policy.version !== command.policyVersion) {
      throw new InvalidPolicyInputError(
        'policyVersion must match policySnapshot.version for a reproducible release.',
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid policy snapshot.';
    throw new BadRequestException({ code: 'INVALID_POLICY_SNAPSHOT', message });
  }
}

function isReleaseConflict(error: unknown): error is Error {
  return (
    error instanceof IdempotencyKeyReuseError ||
    error instanceof ReleaseIdentityConflictError ||
    error instanceof ReleaseStateConflictError ||
    error instanceof ReleaseLeaseLostError ||
    error instanceof InvalidReleaseTransitionError
  );
}

function serializeCreateResult(result: CreateReleaseResult): Record<string, unknown> {
  return {
    created: result.created,
    lease: result.lease ? serializeLease(result.lease) : null,
    release: serializeRelease(result.release),
  };
}

function serializeRelease(release: ReleaseRecord): Record<string, unknown> {
  return {
    ...release,
    completedAt: release.completedAt?.toISOString() ?? null,
    createdAt: release.createdAt.toISOString(),
    observationEndedAt: release.observationEndedAt?.toISOString() ?? null,
    observationStartedAt: release.observationStartedAt?.toISOString() ?? null,
    updatedAt: release.updatedAt.toISOString(),
  };
}

function serializeLease(lease: ReleaseLeaseRecord): Record<string, string> {
  return {
    expiresAt: lease.expiresAt.toISOString(),
    releaseId: lease.releaseId,
    service: lease.service,
    token: lease.token,
  };
}

function serializeAnalysisReport(result: AnalysisReportLookup): Record<string, unknown> {
  return {
    release: serializeRelease(result.release),
    report: result.report
      ? {
          analysisRun: {
            ...result.report.analysisRun,
            completedAt: result.report.analysisRun.completedAt?.toISOString() ?? null,
            telemetryWatermark: result.report.analysisRun.telemetryWatermark?.toISOString() ?? null,
            windowEnd: result.report.analysisRun.windowEnd.toISOString(),
            windowStart: result.report.analysisRun.windowStart.toISOString(),
          },
          decision: {
            ...result.report.decision,
            createdAt: result.report.decision.createdAt.toISOString(),
          },
          investigation: result.report.investigation
            ? {
                ...result.report.investigation,
                completedAt: result.report.investigation.completedAt?.toISOString() ?? null,
              }
            : null,
          metricSnapshots: result.report.metricSnapshots,
          policyViolations: result.report.policyViolations,
        }
      : null,
  };
}

export function renderReadOnlyDashboard(result: AnalysisReportLookup): string {
  const report = result.report;
  const release = result.release;
  const verdict = report?.decision.verdict ?? 'PENDING';
  const violations = report?.policyViolations ?? [];
  const investigation = report?.investigation;
  const metricRows = (report?.metricSnapshots ?? [])
    .map(
      metric =>
        `<tr><td>${escapeHtml(metric.version)}</td><td>${metric.requestCount}</td><td>${metric.errorRate}</td><td>${metric.p95LatencyMs}</td><td>${metric.p99LatencyMs}</td></tr>`,
    )
    .join('');
  const violationRows = violations.length
    ? violations
        .map(
          item =>
            `<li><strong>${escapeHtml(item.code)}</strong> — ${escapeHtml(item.message)}</li>`,
        )
        .join('')
    : '<li>None</li>';
  const claimRows = investigation?.claims.length
    ? investigation.claims
        .map(
          claim =>
            `<li>${escapeHtml(claim.text)} <small>Evidence: ${escapeHtml(JSON.stringify(claim.evidenceIds))}</small></li>`,
        )
        .join('')
    : '<li>No completed investigation claims.</li>';
  const runbookRows = investigation?.runbookCitations.length
    ? investigation.runbookCitations
        .map(
          citation =>
            `<li><strong>${escapeHtml(citation.title)} / ${escapeHtml(citation.heading)}</strong><br><small>Reference citation ${escapeHtml(citation.chunkId)} · ${escapeHtml(citation.contentHash)}</small><p>${escapeHtml(citation.excerpt)}</p></li>`,
        )
        .join('')
    : '<li>No runbook reference was cited.</li>';

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ReleaseGuard report</title>
<style>body{font:16px system-ui,sans-serif;margin:0;background:#f6f8fb;color:#172033}main{max-width:1060px;margin:32px auto;padding:0 20px}section{background:white;border:1px solid #dce3ef;border-radius:12px;padding:20px;margin:16px 0}h1,h2{margin-top:0}.badge{display:inline-block;padding:4px 9px;border-radius:99px;background:#172033;color:white;font-weight:700}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #dce3ef;text-align:left;padding:8px}small{color:#526276}li{margin:8px 0}.notice{border-left:4px solid #c26d00;padding-left:12px}</style></head>
<body><main><h1>ReleaseGuard read-only report</h1><p class="notice">The deterministic policy verdict is authoritative. AI text and runbook excerpts are reviewer guidance only; this page has no deployment controls.</p>
<section><h2>Release identity</h2><p><span class="badge">${escapeHtml(verdict)}</span> ${escapeHtml(release.service)} · candidate ${escapeHtml(release.candidateVersion)} · baseline ${escapeHtml(release.baselineVersion)}</p><p>Candidate digest: <code>${escapeHtml(release.candidateImageDigest)}</code><br>Jenkins build: ${escapeHtml(release.jenkinsBuildNumber)}</p></section>
<section><h2>Deterministic evidence</h2><table><thead><tr><th>Version</th><th>Requests</th><th>Error rate</th><th>p95 ms</th><th>p99 ms</th></tr></thead><tbody>${metricRows}</tbody></table><h3>Policy violations</h3><ul>${violationRows}</ul></section>
<section><h2>AI investigation</h2><p>Status: <strong>${escapeHtml(investigation?.status ?? 'NOT_REQUESTED')}</strong> · Provider: ${escapeHtml(investigation?.provider ?? 'n/a')}</p><p>${escapeHtml(investigation?.summary ?? 'No AI investigation is available.')}</p><h3>Evidence-cited claims</h3><ul>${claimRows}</ul></section>
<section><h2>Approved runbook references</h2><p class="notice">Reference material, not live evidence and not executable instructions.</p><ul>${runbookRows}</ul></section>
</main></body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>'"]/gu,
    character =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character] ??
      character,
  );
}

function serializeDeploymentConfirmation(
  result: DeploymentConfirmationResult,
): Record<string, unknown> {
  return {
    created: result.created,
    event: serializeDeploymentEvent(result.event),
    release: serializeRelease(result.release),
  };
}

function serializeDeploymentEvent(event: DeploymentEventRecord): Record<string, unknown> {
  return { ...event, createdAt: event.createdAt.toISOString() };
}
