import 'reflect-metadata';

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { initializeTelemetry } from '@releaseguard/telemetry';

import { InventoryModule } from './inventory.module.js';
import { parseInventoryConfig, type InventoryConfig } from './runtime-config.js';
import { INVENTORY_CONFIG } from './inventory.tokens.js';

async function bootstrap(): Promise<void> {
  const startupConfig = parseInventoryConfig();
  const telemetry = initializeTelemetry(startupConfig.telemetry);
  const application = await NestFactory.create<NestFastifyApplication>(
    InventoryModule,
    new FastifyAdapter(),
  );
  const config = application.get<InventoryConfig>(INVENTORY_CONFIG);

  application.enableShutdownHooks();
  process.once('SIGINT', () => void telemetry.shutdown());
  process.once('SIGTERM', () => void telemetry.shutdown());
  await application.listen({ host: '0.0.0.0', port: config.port });
  Logger.log(`Inventory ${config.serviceVersion} listening on ${config.port}.`, 'Bootstrap');
}

void bootstrap();
