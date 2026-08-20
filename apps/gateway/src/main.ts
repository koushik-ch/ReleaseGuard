import 'reflect-metadata';

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { initializeTelemetry } from '@releaseguard/telemetry';

import { GatewayModule } from './gateway.module.js';
import { parseGatewayConfig, type GatewayConfig } from './runtime-config.js';
import { GATEWAY_CONFIG } from './gateway.tokens.js';

async function bootstrap(): Promise<void> {
  const startupConfig = parseGatewayConfig();
  const telemetry = initializeTelemetry(startupConfig.telemetry);
  const application = await NestFactory.create<NestFastifyApplication>(
    GatewayModule,
    new FastifyAdapter(),
  );
  const config = application.get<GatewayConfig>(GATEWAY_CONFIG);

  application.enableShutdownHooks();
  process.once('SIGINT', () => void telemetry.shutdown());
  process.once('SIGTERM', () => void telemetry.shutdown());
  await application.listen({ host: '0.0.0.0', port: config.port });
  Logger.log(`Gateway listening on ${config.port}.`, 'Bootstrap');
}

void bootstrap();
