import 'reflect-metadata';

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { PRISMA_DATABASE } from './api.tokens.js';
import type { PrismaDatabase } from './prisma-database.js';
import { ReleaseGuardApiModule } from './releaseguard-api.module.js';
import { parseApiConfig } from './runtime-config.js';

async function bootstrap(): Promise<void> {
  const startupConfig = parseApiConfig();
  const application = await NestFactory.create<NestFastifyApplication>(
    ReleaseGuardApiModule,
    new FastifyAdapter(),
  );
  const database = application.get<PrismaDatabase>(PRISMA_DATABASE);

  application.enableShutdownHooks();

  try {
    await database.connect();
    await application.listen({ host: '0.0.0.0', port: startupConfig.port });
    Logger.log(`ReleaseGuard API listening on ${startupConfig.port}.`, 'Bootstrap');
  } catch (error) {
    await application.close();
    throw error;
  }
}

void bootstrap().catch(error => {
  Logger.error(error, 'Bootstrap');
  process.exitCode = 1;
});
