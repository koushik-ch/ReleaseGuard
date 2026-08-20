import { describe, expect, it } from 'vitest';

import { InvalidRunbookError, parseApprovedRunbook } from './runbook.js';

const valid = `---
id: checkout-latency
title: Checkout latency review
service: checkout-service
tags: [latency, canary]
last_reviewed: 2026-08-17
owner: platform
---
# Scope

Use reviewed evidence.

# Next step

Inspect bounded aggregates only.`;

describe('parseApprovedRunbook', () => {
  it('normalizes reviewed Markdown into stable bounded chunks', () => {
    const runbook = parseApprovedRunbook(valid.replaceAll('\n', '\r\n'));
    expect(runbook.chunks).toHaveLength(2);
    expect(runbook).toMatchObject({ service: 'checkout-service', sourceId: 'checkout-latency' });
  });

  it('rejects unreviewed metadata fields', () => {
    expect(() =>
      parseApprovedRunbook(valid.replace('owner: platform', 'owner: platform\nurl: https://x')),
    ).toThrow(InvalidRunbookError);
  });
});
