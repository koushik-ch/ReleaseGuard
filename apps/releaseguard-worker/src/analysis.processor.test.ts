import { describe, expect, it, vi } from 'vitest';
import { UnrecoverableError, type Job } from 'bullmq';

import type { AnalysisJobPayload } from './analysis.types.js';
import { AnalysisProcessor } from './analysis.processor.js';
import type { ReleaseAnalysisService } from './analysis.service.js';
import { AnalysisRunNotFoundError } from './analysis.store.js';
import { TelemetryUnavailableError } from './telemetry.repository.js';

const payload: AnalysisJobPayload = {
  analysisRunId: '29ee301d-dcfa-47a8-91c6-a1589f394c89',
  releaseId: '92f26917-56a2-4a2d-9c6a-b5f0768f5ac2',
};

function job(name = 'analyze', attemptsMade = 0, attempts = 3): Job<AnalysisJobPayload> {
  return {
    attemptsMade,
    data: payload,
    name,
    opts: { attempts },
  } as Job<AnalysisJobPayload>;
}

describe('AnalysisProcessor', () => {
  it('passes the final-attempt flag derived from BullMQ attemptsMade', async () => {
    const execute = vi.fn().mockResolvedValue(undefined);
    const processor = new AnalysisProcessor({ execute } as unknown as ReleaseAnalysisService);

    await processor.process(job('analyze', 2, 3));

    expect(execute).toHaveBeenCalledWith(payload, true);
  });

  it('marks a missing durable run unrecoverable instead of consuming retries', async () => {
    const processor = new AnalysisProcessor({
      execute: vi.fn().mockRejectedValue(new AnalysisRunNotFoundError(payload.analysisRunId)),
    } as unknown as ReleaseAnalysisService);

    await expect(processor.process(job())).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('preserves retryability for telemetry transport failures', async () => {
    const unavailable = new TelemetryUnavailableError(new Error('connection refused'));
    const processor = new AnalysisProcessor({
      execute: vi.fn().mockRejectedValue(unavailable),
    } as unknown as ReleaseAnalysisService);

    await expect(processor.process(job())).rejects.toBe(unavailable);
  });
});
