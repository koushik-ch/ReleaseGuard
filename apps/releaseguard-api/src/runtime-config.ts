export interface ApiConfig {
  readonly databaseUrl: string;
  readonly jenkinsToken: string;
  readonly leaseTtlSeconds: number;
  readonly port: number;
  readonly redisUrl: string;
}

function requiredValue(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]?.trim();

  if (!value) {
    throw new Error(`${name} must be set.`);
  }

  return value;
}

function parseInteger(
  value: string | undefined,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const parsed = Number(value ?? fallback);

  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }

  return parsed;
}

function parseDatabaseUrl(value: string): string {
  try {
    const url = new URL(value);

    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
      throw new Error('DATABASE_URL must use the postgres or postgresql scheme.');
    }

    return url.toString();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('DATABASE_URL')) {
      throw error;
    }

    throw new Error('DATABASE_URL must be an absolute PostgreSQL URL.');
  }
}

function parseRedisUrl(value: string): string {
  try {
    const url = new URL(value);

    if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
      throw new Error('REDIS_URL must use the redis or rediss scheme.');
    }

    return url.toString();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('REDIS_URL')) {
      throw error;
    }

    throw new Error('REDIS_URL must be an absolute Redis URL.');
  }
}

/** Runtime configuration intentionally has no development defaults for secrets. */
export function parseApiConfig(environment = process.env): ApiConfig {
  return {
    databaseUrl: parseDatabaseUrl(requiredValue(environment, 'DATABASE_URL')),
    jenkinsToken: requiredValue(environment, 'RELEASEGUARD_JENKINS_TOKEN'),
    leaseTtlSeconds: parseInteger(
      environment.RELEASE_LEASE_TTL_SECONDS,
      'RELEASE_LEASE_TTL_SECONDS',
      120,
      30,
      3_600,
    ),
    port: parseInteger(environment.PORT, 'PORT', 3000, 1, 65_535),
    redisUrl: parseRedisUrl(requiredValue(environment, 'REDIS_URL')),
  };
}
