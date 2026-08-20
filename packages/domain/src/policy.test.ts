import { describe, expect, it } from 'vitest';

import {
  demoV1Policy,
  InvalidPolicyInputError,
  parseReleasePolicy,
  RiskEngine,
  type EvaluationContext,
  type MetricComparison,
} from './policy.js';

const engine = new RiskEngine();
const context: EvaluationContext = {
  telemetryWatermark: new Date('2026-08-16T12:05:00.000Z'),
  windowEnd: new Date('2026-08-16T12:05:05.000Z'),
};
const healthy: MetricComparison = {
  baseline: {
    errorRate: 0.003,
    p50LatencyMs: 40,
    p95LatencyMs: 150,
    p99LatencyMs: 220,
    requestCount: 1_000,
    serverErrorCount: 3,
    version: 'v1.0.0',
  },
  candidate: {
    errorRate: 0.005,
    p50LatencyMs: 45,
    p95LatencyMs: 180,
    p99LatencyMs: 300,
    requestCount: 200,
    serverErrorCount: 1,
    version: 'v2.0.0',
  },
};

describe('RiskEngine', () => {
  it('fails closed when the telemetry watermark is stale', () => {
    const decision = engine.evaluate(
      healthy,
      { ...context, telemetryWatermark: new Date('2026-08-16T12:04:54.000Z') },
      demoV1Policy,
    );

    expect(decision.verdict).toBe('INSUFFICIENT_DATA');
    expect(decision.violations[0]?.code).toBe('TELEMETRY_WATERMARK_STALE');
  });

  it('fails closed when the telemetry watermark is missing', () => {
    const decision = engine.evaluate(
      healthy,
      { ...context, telemetryWatermark: null },
      demoV1Policy,
    );

    expect(decision.verdict).toBe('INSUFFICIENT_DATA');
    expect(decision.violations[0]?.code).toBe('TELEMETRY_WATERMARK_STALE');
  });

  it('fails closed when the candidate sample is insufficient', () => {
    const decision = engine.evaluate(
      { ...healthy, candidate: { ...healthy.candidate, requestCount: 99 } },
      context,
      demoV1Policy,
    );

    expect(decision.verdict).toBe('INSUFFICIENT_DATA');
  });

  it('rolls back a critical candidate-only error-rate regression', () => {
    const decision = engine.evaluate(
      {
        ...healthy,
        candidate: { ...healthy.candidate, errorRate: 0.06, serverErrorCount: 12 },
      },
      context,
      demoV1Policy,
    );

    expect(decision).toMatchObject({ riskScore: 100, verdict: 'ROLLBACK' });
    expect(decision.violations[0]?.code).toBe('CRITICAL_ERROR_RATE');
  });

  it('holds a shared absolute SLO failure instead of blaming the candidate', () => {
    const decision = engine.evaluate(
      {
        baseline: { ...healthy.baseline, p95LatencyMs: 600, p99LatencyMs: 650 },
        candidate: { ...healthy.candidate, p95LatencyMs: 650, p99LatencyMs: 700 },
      },
      context,
      demoV1Policy,
    );

    expect(decision.verdict).toBe('HOLD');
    expect(decision.violations[0]?.code).toBe('SHARED_DEPENDENCY_GUARD');
  });

  it('uses a zero-safe stable error-rate floor and bounded risk score', () => {
    const decision = engine.evaluate(
      {
        baseline: { ...healthy.baseline, errorRate: 0, serverErrorCount: 0 },
        candidate: {
          ...healthy.candidate,
          errorRate: 0.001,
          requestCount: 1_000,
          serverErrorCount: 1,
        },
      },
      context,
      demoV1Policy,
    );

    expect(decision.verdict).toBe('PROMOTE');
    expect(decision.riskScore).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(decision.riskScore)).toBe(true);
  });

  it('rejects a non-positive stable P95 rather than dividing by zero', () => {
    expect(() =>
      engine.evaluate(
        { ...healthy, baseline: { ...healthy.baseline, p95LatencyMs: 0 } },
        context,
        demoV1Policy,
      ),
    ).toThrow(InvalidPolicyInputError);
  });

  it('treats P99 as a diagnostic at the exact freshness boundary', () => {
    const decision = engine.evaluate(
      healthy,
      { ...context, telemetryWatermark: new Date('2026-08-16T12:04:55.000Z') },
      demoV1Policy,
    );

    expect(decision.verdict).toBe('PROMOTE');
    expect(decision.violations).toContainEqual(
      expect.objectContaining({ code: 'P99_DIAGNOSTIC_SAMPLE_TOO_SMALL', severity: 'INFO' }),
    );
  });

  it('uses bounded non-critical risk thresholds for hold and rollback', () => {
    const hold = engine.evaluate(
      {
        ...healthy,
        candidate: { ...healthy.candidate, p95LatencyMs: 201 },
      },
      context,
      demoV1Policy,
    );
    const rollback = engine.evaluate(
      {
        ...healthy,
        candidate: {
          ...healthy.candidate,
          errorRate: 0.02,
          p95LatencyMs: 300,
          serverErrorCount: 4,
        },
      },
      context,
      demoV1Policy,
    );

    expect(hold).toMatchObject({ riskScore: 38, verdict: 'HOLD' });
    expect(rollback).toMatchObject({ riskScore: 69, verdict: 'ROLLBACK' });
    expect(hold.violations).toContainEqual(
      expect.objectContaining({ code: 'RISK_SCORE_HOLD', severity: 'WARNING' }),
    );
    expect(rollback.violations).toContainEqual(
      expect.objectContaining({ code: 'RISK_SCORE_ROLLBACK', severity: 'CRITICAL' }),
    );
  });

  it('rejects inconsistent counter/rate or percentile evidence', () => {
    expect(() =>
      engine.evaluate(
        {
          ...healthy,
          candidate: { ...healthy.candidate, errorRate: 0.02 },
        },
        context,
        demoV1Policy,
      ),
    ).toThrow(InvalidPolicyInputError);
    expect(() =>
      engine.evaluate(
        {
          ...healthy,
          candidate: { ...healthy.candidate, p50LatencyMs: 200, p95LatencyMs: 180 },
        },
        context,
        demoV1Policy,
      ),
    ).toThrow(InvalidPolicyInputError);
  });

  it('rejects an incomplete persisted policy instead of applying a current default', () => {
    expect(() => parseReleasePolicy({ minimumCanaryRequests: 100 })).toThrow(
      InvalidPolicyInputError,
    );
  });
});
