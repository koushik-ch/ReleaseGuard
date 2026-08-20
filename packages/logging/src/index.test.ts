import { describe, expect, it } from 'vitest';

import { SENSITIVE_LOG_PATHS } from './index.js';

describe('logging redaction policy', () => {
  it('covers credentials and request/response bodies', () => {
    expect(SENSITIVE_LOG_PATHS).toEqual(
      expect.arrayContaining([
        'authorization',
        'cookie',
        'headers.authorization',
        'headers.cookie',
        'body',
        'request.body',
        'response.body',
      ]),
    );
  });
});
