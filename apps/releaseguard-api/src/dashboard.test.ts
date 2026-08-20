import { describe, expect, it } from 'vitest';

import { renderReadOnlyDashboard } from './release.controller.js';
import type { AnalysisReportLookup } from './release.repository.js';

const lookup = {
  release: {
    baselineVersion: 'v1',
    candidateImageDigest: 'sha256:candidate',
    candidateVersion: 'v2',
    jenkinsBuildNumber: '42',
    service: 'checkout-service',
  },
  report: {
    decision: { verdict: 'HOLD' },
    investigation: {
      claims: [{ evidenceIds: ['evidence-id'], text: '<script>unsafe</script>' }],
      provider: 'fixture',
      runbookCitations: [
        {
          chunkId: 'chunk-id',
          contentHash: 'hash',
          excerpt: '<b>reference</b>',
          heading: 'Scope',
          title: 'Reviewed guide',
        },
      ],
      status: 'COMPLETED',
      summary: 'Read only.',
    },
    metricSnapshots: [],
    policyViolations: [],
  },
} as unknown as AnalysisReportLookup;

describe('renderReadOnlyDashboard', () => {
  it('renders citations as escaped reference material with no operational controls', () => {
    const html = renderReadOnlyDashboard(lookup);
    expect(html).toContain('Approved runbook references');
    expect(html).toContain('&lt;script&gt;unsafe&lt;/script&gt;');
    expect(html).toContain('&lt;b&gt;reference&lt;/b&gt;');
    expect(html).not.toContain('<button');
    expect(html).toContain('no deployment controls');
  });
});
