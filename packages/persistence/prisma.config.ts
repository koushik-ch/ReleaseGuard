import { config as loadEnvironment } from 'dotenv';
import { defineConfig } from 'prisma/config';

// CLI-only fallback enables local schema validation/generation without copying
// a secret file. Application processes always validate DATABASE_URL themselves.
loadEnvironment({ path: '../../.env' });

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url:
      process.env.DATABASE_URL ??
      'postgresql://releaseguard:local-development-password@localhost:5432/releaseguard?schema=public',
  },
});
