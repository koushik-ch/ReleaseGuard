import { describe, expect, it } from 'vitest';

import { parseApiConfig } from './runtime-config.js';

const environment: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgresql://releaseguard:password@localhost:5432/releaseguard?schema=public',
  PORT: '3000',
  RELEASEGUARD_JENKINS_TOKEN: 'jenkins-test-token',
  RELEASE_LEASE_TTL_SECONDS: '120',
  REDIS_URL: 'redis://localhost:6379',
};

describe('API runtime configuration', () => {
  it('accepts explicit PostgreSQL and Jenkins control-plane configuration', () => {
    expect(parseApiConfig(environment)).toMatchObject({
      leaseTtlSeconds: 120,
      port: 3000,
    });
  });

  it('rejects a missing control-plane secret and non-PostgreSQL database URL', () => {
    expect(() => parseApiConfig({ ...environment, RELEASEGUARD_JENKINS_TOKEN: '' })).toThrow(
      'RELEASEGUARD_JENKINS_TOKEN must be set',
    );
    expect(() =>
      parseApiConfig({ ...environment, DATABASE_URL: 'mysql://localhost/releaseguard' }),
    ).toThrow('DATABASE_URL must use the postgres or postgresql scheme');
    expect(() => parseApiConfig({ ...environment, REDIS_URL: 'http://localhost:6379' })).toThrow(
      'REDIS_URL must use the redis or rediss scheme',
    );
  });
});
