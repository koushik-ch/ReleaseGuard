import 'reflect-metadata';

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { INestApplicationContext } from '@nestjs/common';
import type { PrismaDatabase } from '@releaseguard/persistence';

import { ReleaseGuardWorkerModule } from './worker.module.js';
import { WORKER_DATABASE } from './worker.tokens.js';

async function bootstrap(): Promise<void> {
  const application = await NestFactory.createApplicationContext(ReleaseGuardWorkerModule);
  const database = application.get<PrismaDatabase>(WORKER_DATABASE);

  application.enableShutdownHooks();
  await database.connect();
  registerDatabaseShutdown(application, database);
  Logger.log('ReleaseGuard analysis worker is consuming release-analysis jobs.', 'Bootstrap');
}

function registerDatabaseShutdown(
  application: INestApplicationContext,
  database: PrismaDatabase,
): void {
  const shutdown = (): void => {
    void application.close().finally(() => void database.disconnect());
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

void bootstrap().catch(error => {
  Logger.error(error, 'Bootstrap');
  process.exitCode = 1;
});
