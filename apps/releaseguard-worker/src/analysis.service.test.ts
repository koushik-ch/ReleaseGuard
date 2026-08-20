import { describe, expect, it } from 'vitest';

import { demoV1Policy, type MetricSnapshot, type TelemetryRepository } from '@releaseguard/domain';

import type { AnalysisClaimResult, AnalysisStore } from './analysis.types.js';
import { ReleaseAnalysisService } from './analysis.service.js';
import { TelemetryUnavailableError } from './telemetry.repository.js';

const metrics: MetricSnapshot[] = [
  {
    errorRate: 0.003,
    p50LatencyMs: 40,
    p95LatencyMs: 150,
    p99LatencyMs: 200,
    requestCount: 1_000,
    serverErrorCount: 3,
    version: 'v1.0.0',
  },
  {
    errorRate: 0.005,
    p50LatencyMs: 45,
    p95LatencyMs: 180,
    p99LatencyMs: 260,
    requestCount: 200,
    serverErrorCount: 1,
    version: 'v2.0.0',
  },
];

const claimed: AnalysisClaimResult = {
  kind: 'claimed',
  run: {
    analysisRunId: '29ee301d-dcfa-47a8-91c6-a1589f394c89',
    release: {
      baselineVersion: 'v1.0.0',
      candidateVersion: 'v2.0.0',
      id: '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2',
      policySnapshot: { ...demoV1Policy },
      policyVersion: 'demo-v1',
    },
    releaseId: '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2',
    windowEnd: new Date('2026-08-16T12:05:00.000Z'),
    windowStart: new Date('2026-08-16T12:00:00.000Z'),
  },
};

function fakeStore(claim: AnalysisClaimResult): {
  readonly completed: unknown[];
  readonly failures: unknown[];
  readonly store: AnalysisStore;
} {
  const completed: unknown[] = [];
  const failures: unknown[] = [];

  return {
    completed,
    failures,
    store: {
      claim: async () => claim,
      complete: async (_runId, result) => {
        completed.push(result);
      },
      fail: async (_runId, failure) => {
        failures.push(failure);
      },
    },
  };
}

function fakeTelemetry(overrides: Partial<TelemetryRepository> = {}): TelemetryRepository {
  return {
    getCanonicalOperationCounts: async () => [],
    getCheckoutMetrics: async () => metrics,
    getErrorSignatures: async () => [],
    getSlowOperations: async () => [],
    getTelemetryWatermark: async () => new Date('2026-08-16T12:04:55.000Z'),
    ...overrides,
  };
}

describe('ReleaseAnalysisService', () => {
  it('persists one deterministic decision after a durable claim', async () => {
    const fixture = fakeStore(claimed);
    const service = new ReleaseAnalysisService(fixture.store, fakeTelemetry());

    await service.execute(
      { analysisRunId: claimed.run.analysisRunId, releaseId: claimed.run.releaseId },
      false,
    );

    expect(fixture.completed).toHaveLength(1);
    expect(fixture.failures).toHaveLength(0);
  });

  it('does not duplicate a completed analysis delivery', async () => {
    const fixture = fakeStore({ kind: 'already-completed' });
    const service = new ReleaseAnalysisService(fixture.store, fakeTelemetry());

    await service.execute(
      {
        analysisRunId: '29ee301d-dcfa-47a8-91c6-a1589f394c89',
        releaseId: '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2',
      },
      false,
    );

    expect(fixture.completed).toHaveLength(0);
    expect(fixture.failures).toHaveLength(0);
  });

  it('allows only one concurrent claimant to query and persist evidence', async () => {
    const fixture = fakeStore(claimed);
    let claimCount = 0;
    let metricQueryCount = 0;
    const store: AnalysisStore = {
      ...fixture.store,
      claim: async () => {
        claimCount += 1;
        return claimCount === 1 ? claimed : { kind: 'busy' };
      },
    };
    const service = new ReleaseAnalysisService(
      store,
      fakeTelemetry({
        getCheckoutMetrics: async () => {
          metricQueryCount += 1;
          return metrics;
        },
      }),
    );

    await Promise.all([
      service.execute(
        { analysisRunId: claimed.run.analysisRunId, releaseId: claimed.run.releaseId },
        false,
      ),
      service.execute(
        { analysisRunId: claimed.run.analysisRunId, releaseId: claimed.run.releaseId },
        false,
      ),
    ]);

    expect(metricQueryCount).toBe(1);
    expect(fixture.completed).toHaveLength(1);
    expect(fixture.failures).toHaveLength(0);
  });

  it('persists INSUFFICIENT_DATA for a stale watermark without retrying', async () => {
    const fixture = fakeStore(claimed);
    const service = new ReleaseAnalysisService(
      fixture.store,
      fakeTelemetry({
        getTelemetryWatermark: async () => new Date('2026-08-16T12:04:40.000Z'),
      }),
    );

    await service.execute(
      { analysisRunId: claimed.run.analysisRunId, releaseId: claimed.run.releaseId },
      false,
    );

    expect(fixture.completed).toContainEqual(
      expect.objectContaining({
        decision: expect.objectContaining({
          verdict: 'INSUFFICIENT_DATA',
          violations: [expect.objectContaining({ code: 'TELEMETRY_WATERMARK_STALE' })],
        }),
      }),
    );
    expect(fixture.failures).toHaveLength(0);
  });

  it('marks ClickHouse failure retryable and lets BullMQ apply backoff', async () => {
    const fixture = fakeStore(claimed);
    const service = new ReleaseAnalysisService(
      fixture.store,
      fakeTelemetry({
        getCheckoutMetrics: async () => {
          throw new TelemetryUnavailableError(new Error('connection refused'));
        },
      }),
    );

    await expect(
      service.execute(
        { analysisRunId: claimed.run.analysisRunId, releaseId: claimed.run.releaseId },
        false,
      ),
    ).rejects.toThrow(TelemetryUnavailableError);
    expect(fixture.failures).toContainEqual({
      code: 'TelemetryUnavailableError',
      retryable: true,
      terminal: false,
    });
  });

  it('records a terminal retryable failure without rethrowing on the final queue attempt', async () => {
    const fixture = fakeStore(claimed);
    const service = new ReleaseAnalysisService(
      fixture.store,
      fakeTelemetry({
        getCheckoutMetrics: async () => {
          throw new TelemetryUnavailableError(new Error('connection refused'));
        },
      }),
    );

    await expect(
      service.execute(
        { analysisRunId: claimed.run.analysisRunId, releaseId: claimed.run.releaseId },
        true,
      ),
    ).resolves.toBeUndefined();
    expect(fixture.failures).toContainEqual({
      code: 'TelemetryUnavailableError',
      retryable: true,
      terminal: true,
    });
  });

  it('records a malformed persisted policy as non-retryable', async () => {
    const malformedClaim: AnalysisClaimResult = {
      kind: 'claimed',
      run: {
        ...claimed.run,
        release: {
          ...claimed.run.release,
          policySnapshot: { version: 'demo-v1' },
        },
      },
    };
    const fixture = fakeStore(malformedClaim);
    const service = new ReleaseAnalysisService(fixture.store, fakeTelemetry());

    await expect(
      service.execute(
        {
          analysisRunId: malformedClaim.run.analysisRunId,
          releaseId: malformedClaim.run.releaseId,
        },
        false,
      ),
    ).resolves.toBeUndefined();
    expect(fixture.failures).toContainEqual({
      code: 'InvalidPolicyInputError',
      retryable: false,
      terminal: true,
    });
  });
});
