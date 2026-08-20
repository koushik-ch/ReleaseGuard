import type { JsonValue } from './index.js';

export const releaseVerdicts = ['PROMOTE', 'HOLD', 'ROLLBACK', 'INSUFFICIENT_DATA'] as const;

export type Verdict = (typeof releaseVerdicts)[number];

export interface MetricSnapshot {
  readonly errorRate: number;
  readonly p50LatencyMs: number;
  readonly p95LatencyMs: number;
  readonly p99LatencyMs: number;
  readonly requestCount: number;
  readonly serverErrorCount: number;
  readonly version: string;
}

export interface MetricComparison {
  readonly baseline: MetricSnapshot;
  readonly candidate: MetricSnapshot;
}

/** A fully persisted, versioned policy snapshot used for a single release. */
export interface ReleasePolicy {
  readonly absoluteMaxErrorRate: number;
  readonly absoluteMaxP95Ms: number;
  readonly criticalMaxErrorRate: number;
  readonly criticalP95IncreasePercent: number;
  readonly holdRiskScore: number;
  readonly maxErrorRateMultiplier: number;
  readonly minimumCanaryRequests: number;
  readonly minimumP99Requests: number;
  readonly rollbackRiskScore: number;
  readonly stableErrorRateFloor: number;
  readonly telemetryLagToleranceSeconds: number;
  readonly version: string;
}

export type PolicyViolationCode =
  | 'CANDIDATE_SAMPLE_TOO_SMALL'
  | 'CRITICAL_ERROR_RATE'
  | 'CRITICAL_LATENCY_REGRESSION'
  | 'ERROR_RATE_MULTIPLIER'
  | 'P99_DIAGNOSTIC_SAMPLE_TOO_SMALL'
  | 'RISK_SCORE_HOLD'
  | 'RISK_SCORE_ROLLBACK'
  | 'SHARED_DEPENDENCY_GUARD'
  | 'TELEMETRY_WATERMARK_STALE';

export interface PolicyViolation {
  readonly code: PolicyViolationCode;
  readonly message: string;
  readonly observedValue: number | null;
  readonly severity: 'CRITICAL' | 'INFO' | 'WARNING';
  readonly threshold: number | null;
  readonly unit: 'count' | 'milliseconds' | 'percent' | 'ratio' | 'score' | 'timestamp';
}

export interface EvaluationContext {
  readonly telemetryWatermark: Date | null;
  readonly windowEnd: Date;
}

export interface ReleaseDecision {
  readonly errorDeltaPercentagePoints: number | null;
  readonly p95IncreasePercent: number | null;
  readonly reasons: readonly string[];
  readonly riskScore: number;
  readonly verdict: Verdict;
  readonly violations: readonly PolicyViolation[];
}

export class InvalidPolicyInputError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidPolicyInputError';
  }
}

/** Default policy for the reproducible local demonstration. */
export const demoV1Policy: ReleasePolicy = Object.freeze({
  absoluteMaxErrorRate: 0.02,
  absoluteMaxP95Ms: 500,
  criticalMaxErrorRate: 0.05,
  criticalP95IncreasePercent: 200,
  holdRiskScore: 30,
  maxErrorRateMultiplier: 3,
  minimumCanaryRequests: 100,
  minimumP99Requests: 1_000,
  rollbackRiskScore: 60,
  stableErrorRateFloor: 0.001,
  telemetryLagToleranceSeconds: 10,
  version: 'demo-v1',
});

/**
 * Pure, synchronous deterministic policy evaluator. This module never imports
 * infrastructure libraries: the worker supplies already-normalized metrics in
 * milliseconds and a telemetry watermark.
 */
export class RiskEngine {
  evaluate(
    comparison: MetricComparison | null,
    context: EvaluationContext,
    policy: ReleasePolicy,
  ): ReleaseDecision {
    assertPolicy(policy);
    assertDate(context.windowEnd, 'windowEnd');

    const staleThreshold = new Date(
      context.windowEnd.getTime() - policy.telemetryLagToleranceSeconds * 1_000,
    );

    if (!context.telemetryWatermark || context.telemetryWatermark < staleThreshold) {
      return insufficientDataDecision([
        violation(
          'TELEMETRY_WATERMARK_STALE',
          'Telemetry does not cover the full observation window.',
          context.telemetryWatermark?.getTime() ?? null,
          'WARNING',
          staleThreshold.getTime(),
          'timestamp',
        ),
      ]);
    }

    assertDate(context.telemetryWatermark, 'telemetryWatermark');

    if (!comparison) {
      return insufficientDataDecision([
        violation(
          'CANDIDATE_SAMPLE_TOO_SMALL',
          'Stable and candidate metrics are both required for comparison.',
          null,
          'WARNING',
          policy.minimumCanaryRequests,
          'count',
        ),
      ]);
    }

    if (comparison.candidate.requestCount < policy.minimumCanaryRequests) {
      return insufficientDataDecision([
        violation(
          'CANDIDATE_SAMPLE_TOO_SMALL',
          'Candidate request count is below the policy minimum.',
          comparison.candidate.requestCount,
          'WARNING',
          policy.minimumCanaryRequests,
          'count',
        ),
      ]);
    }

    assertSnapshot(comparison.baseline, 'baseline', true);
    assertSnapshot(comparison.candidate, 'candidate', false);

    const errorDelta = Math.max(0, comparison.candidate.errorRate - comparison.baseline.errorRate);
    const p95IncreasePercent =
      (100 * (comparison.candidate.p95LatencyMs - comparison.baseline.p95LatencyMs)) /
      comparison.baseline.p95LatencyMs;
    const violations: PolicyViolation[] = [];
    const candidateAndBaselineBreachError =
      comparison.candidate.errorRate > policy.absoluteMaxErrorRate &&
      comparison.baseline.errorRate > policy.absoluteMaxErrorRate;
    const candidateAndBaselineBreachLatency =
      comparison.candidate.p95LatencyMs > policy.absoluteMaxP95Ms &&
      comparison.baseline.p95LatencyMs > policy.absoluteMaxP95Ms;

    if (candidateAndBaselineBreachError || candidateAndBaselineBreachLatency) {
      violations.push(
        violation(
          'SHARED_DEPENDENCY_GUARD',
          'Stable and candidate simultaneously breach an absolute SLO; do not attribute it to the candidate alone.',
          null,
          'WARNING',
          null,
          'ratio',
        ),
      );

      return decision('HOLD', 0, errorDelta, p95IncreasePercent, violations);
    }

    const errorRateReference = Math.max(comparison.baseline.errorRate, policy.stableErrorRateFloor);
    const criticalError =
      comparison.candidate.errorRate > policy.criticalMaxErrorRate &&
      comparison.candidate.errorRate > errorRateReference * policy.maxErrorRateMultiplier;
    const criticalLatency =
      comparison.candidate.p95LatencyMs > policy.absoluteMaxP95Ms &&
      p95IncreasePercent > policy.criticalP95IncreasePercent;

    if (criticalError) {
      violations.push(
        violation(
          'CRITICAL_ERROR_RATE',
          'Candidate error rate crosses the critical absolute and relative limits.',
          comparison.candidate.errorRate,
          'CRITICAL',
          policy.criticalMaxErrorRate,
          'ratio',
        ),
      );
    }

    if (criticalLatency) {
      violations.push(
        violation(
          'CRITICAL_LATENCY_REGRESSION',
          'Candidate P95 crosses the critical absolute and relative limits.',
          comparison.candidate.p95LatencyMs,
          'CRITICAL',
          policy.absoluteMaxP95Ms,
          'milliseconds',
        ),
      );
    }

    if (criticalError || criticalLatency) {
      return decision('ROLLBACK', 100, errorDelta, p95IncreasePercent, violations);
    }

    if (comparison.candidate.errorRate > errorRateReference * policy.maxErrorRateMultiplier) {
      violations.push(
        violation(
          'ERROR_RATE_MULTIPLIER',
          'Candidate error rate exceeds the stable-relative multiplier.',
          comparison.candidate.errorRate,
          'WARNING',
          errorRateReference * policy.maxErrorRateMultiplier,
          'ratio',
        ),
      );
    }

    if (comparison.candidate.requestCount < policy.minimumP99Requests) {
      violations.push(
        violation(
          'P99_DIAGNOSTIC_SAMPLE_TOO_SMALL',
          'P99 is retained for diagnostics only because its sample size is below the policy minimum.',
          comparison.candidate.requestCount,
          'INFO',
          policy.minimumP99Requests,
          'count',
        ),
      );
    }

    const errorScore = Math.min(40, errorDelta * 2_000);
    const p95Score = Math.min(35, Math.max(0, p95IncreasePercent));
    const absoluteP95Score = comparison.candidate.p95LatencyMs > policy.absoluteMaxP95Ms ? 10 : 0;
    const riskScore = roundScore(Math.min(100, errorScore + p95Score + absoluteP95Score));
    const verdict =
      riskScore >= policy.rollbackRiskScore
        ? 'ROLLBACK'
        : riskScore >= policy.holdRiskScore
          ? 'HOLD'
          : 'PROMOTE';

    if (verdict === 'ROLLBACK') {
      violations.push(
        violation(
          'RISK_SCORE_ROLLBACK',
          'Candidate risk score meets the deterministic rollback threshold.',
          riskScore,
          'CRITICAL',
          policy.rollbackRiskScore,
          'score',
        ),
      );
    } else if (verdict === 'HOLD') {
      violations.push(
        violation(
          'RISK_SCORE_HOLD',
          'Candidate risk score requires Jenkins-owned human approval.',
          riskScore,
          'WARNING',
          policy.holdRiskScore,
          'score',
        ),
      );
    }

    return decision(verdict, riskScore, errorDelta, p95IncreasePercent, violations);
  }
}

/**
 * Converts a stored JSON policy snapshot into the strict runtime form. This
 * makes a malformed policy a non-retryable configuration error rather than a
 * potentially unsafe fallback to a new default.
 */
export function parseReleasePolicy(snapshot: JsonValue): ReleasePolicy {
  if (!isJsonObject(snapshot)) {
    throw new InvalidPolicyInputError('Policy snapshot must be a JSON object.');
  }

  const policy: ReleasePolicy = {
    absoluteMaxErrorRate: readRate(snapshot, 'absoluteMaxErrorRate'),
    absoluteMaxP95Ms: readPositiveNumber(snapshot, 'absoluteMaxP95Ms'),
    criticalMaxErrorRate: readRate(snapshot, 'criticalMaxErrorRate'),
    criticalP95IncreasePercent: readPositiveNumber(snapshot, 'criticalP95IncreasePercent'),
    holdRiskScore: readScore(snapshot, 'holdRiskScore'),
    maxErrorRateMultiplier: readPositiveNumber(snapshot, 'maxErrorRateMultiplier'),
    minimumCanaryRequests: readPositiveInteger(snapshot, 'minimumCanaryRequests'),
    minimumP99Requests: readPositiveInteger(snapshot, 'minimumP99Requests'),
    rollbackRiskScore: readScore(snapshot, 'rollbackRiskScore'),
    stableErrorRateFloor: readRate(snapshot, 'stableErrorRateFloor'),
    telemetryLagToleranceSeconds: readNonNegativeInteger(snapshot, 'telemetryLagToleranceSeconds'),
    version: readNonEmptyString(snapshot, 'version'),
  };

  assertPolicy(policy);
  return policy;
}

function decision(
  verdict: Verdict,
  riskScore: number,
  errorDelta: number,
  p95IncreasePercent: number,
  violations: readonly PolicyViolation[],
): ReleaseDecision {
  return {
    errorDeltaPercentagePoints: roundScore(errorDelta * 100),
    p95IncreasePercent: roundScore(p95IncreasePercent),
    reasons: violations.map(item => item.message),
    riskScore,
    verdict,
    violations,
  };
}

function insufficientDataDecision(violations: readonly PolicyViolation[]): ReleaseDecision {
  return {
    errorDeltaPercentagePoints: null,
    p95IncreasePercent: null,
    reasons: violations.map(item => item.message),
    riskScore: 0,
    verdict: 'INSUFFICIENT_DATA',
    violations,
  };
}

function violation(
  code: PolicyViolationCode,
  message: string,
  observedValue: number | null,
  severity: PolicyViolation['severity'],
  threshold: number | null,
  unit: PolicyViolation['unit'],
): PolicyViolation {
  return { code, message, observedValue, severity, threshold, unit };
}

function assertPolicy(policy: ReleasePolicy): void {
  if (
    policy.holdRiskScore >= policy.rollbackRiskScore ||
    policy.rollbackRiskScore > 100 ||
    policy.maxErrorRateMultiplier <= 1 ||
    policy.criticalMaxErrorRate < policy.absoluteMaxErrorRate
  ) {
    throw new InvalidPolicyInputError('Policy thresholds are internally inconsistent.');
  }
}

function assertSnapshot(
  snapshot: MetricSnapshot,
  name: string,
  requiresPositiveP95: boolean,
): void {
  const expectedErrorRate =
    snapshot.requestCount === 0 ? 0 : snapshot.serverErrorCount / snapshot.requestCount;

  if (
    !Number.isInteger(snapshot.requestCount) ||
    snapshot.requestCount < 0 ||
    !Number.isInteger(snapshot.serverErrorCount) ||
    snapshot.serverErrorCount < 0 ||
    snapshot.serverErrorCount > snapshot.requestCount ||
    !Number.isFinite(snapshot.errorRate) ||
    snapshot.errorRate < 0 ||
    snapshot.errorRate > 1 ||
    Math.abs(snapshot.errorRate - expectedErrorRate) > 1e-9 ||
    !Number.isFinite(snapshot.p50LatencyMs) ||
    snapshot.p50LatencyMs < 0 ||
    !Number.isFinite(snapshot.p95LatencyMs) ||
    snapshot.p95LatencyMs < 0 ||
    !Number.isFinite(snapshot.p99LatencyMs) ||
    snapshot.p99LatencyMs < 0 ||
    snapshot.p50LatencyMs > snapshot.p95LatencyMs ||
    snapshot.p95LatencyMs > snapshot.p99LatencyMs ||
    (requiresPositiveP95 && snapshot.p95LatencyMs <= 0) ||
    snapshot.version.trim().length === 0
  ) {
    throw new InvalidPolicyInputError(`Invalid ${name} metric snapshot.`);
  }
}

function assertDate(value: Date, name: string): void {
  if (Number.isNaN(value.getTime())) {
    throw new InvalidPolicyInputError(`${name} must be a valid Date.`);
  }
}

function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

function isJsonObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return value !== null && !Array.isArray(value) && typeof value === 'object';
}

function readNonEmptyString(record: { readonly [key: string]: JsonValue }, key: string): string {
  const value = record[key];

  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new InvalidPolicyInputError(`Policy ${key} must be a non-empty string.`);
  }

  return value;
}

function readPositiveNumber(record: { readonly [key: string]: JsonValue }, key: string): number {
  const value = record[key];

  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new InvalidPolicyInputError(`Policy ${key} must be a positive finite number.`);
  }

  return value;
}

function readRate(record: { readonly [key: string]: JsonValue }, key: string): number {
  const value = record[key];

  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new InvalidPolicyInputError(`Policy ${key} must be a rate between 0 and 1.`);
  }

  return value;
}

function readPositiveInteger(record: { readonly [key: string]: JsonValue }, key: string): number {
  const value = record[key];

  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new InvalidPolicyInputError(`Policy ${key} must be a positive integer.`);
  }

  return value;
}

function readNonNegativeInteger(
  record: { readonly [key: string]: JsonValue },
  key: string,
): number {
  const value = record[key];

  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new InvalidPolicyInputError(`Policy ${key} must be a non-negative integer.`);
  }

  return value;
}

function readScore(record: { readonly [key: string]: JsonValue }, key: string): number {
  const value = record[key];

  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new InvalidPolicyInputError(`Policy ${key} must be a score between 0 and 100.`);
  }

  return value;
}
