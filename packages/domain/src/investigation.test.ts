import { describe, expect, it } from 'vitest';

import { InvalidInvestigationReportError, parseInvestigationReport } from './investigation.js';

const evidenceId = '11111111-1111-4111-8111-111111111111';

describe('parseInvestigationReport', () => {
  it('accepts a compact evidence-cited report', () => {
    expect(
      parseInvestigationReport({
        claims: [{ confidence: 'MEDIUM', evidenceIds: [evidenceId], text: 'Metrics increased.' }],
        confidence: 'MEDIUM',
        probableCause: 'Candidate regression.',
        recommendedAction: 'Keep the deterministic verdict.',
        summary: 'One cited claim.',
      }),
    ).toMatchObject({ confidence: 'MEDIUM', claims: [{ evidenceIds: [evidenceId] }] });
  });

  it('rejects claims without owned-format evidence identifiers', () => {
    expect(() =>
      parseInvestigationReport({
        claims: [{ confidence: 'LOW', evidenceIds: ['not-a-uuid'], text: 'Unsupported.' }],
        confidence: 'LOW',
        probableCause: 'Unknown.',
        recommendedAction: 'Review.',
        summary: 'Invalid citation.',
      }),
    ).toThrow(InvalidInvestigationReportError);
  });
});
