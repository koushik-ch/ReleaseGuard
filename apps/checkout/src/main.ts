import 'reflect-metadata';

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { initializeTelemetry } from '@releaseguard/telemetry';

import { CheckoutModule } from './checkout.module.js';
import { parseCheckoutConfig, type CheckoutConfig } from './runtime-config.js';
import { CHECKOUT_CONFIG } from './checkout.tokens.js';

async function bootstrap(): Promise<void> {
  const startupConfig = parseCheckoutConfig();
  const telemetry = initializeTelemetry(startupConfig.telemetry);
  const application = await NestFactory.create<NestFastifyApplication>(
    CheckoutModule,
    new FastifyAdapter(),
  );
  const config = application.get<CheckoutConfig>(CHECKOUT_CONFIG);

  application.enableShutdownHooks();
  process.once('SIGINT', () => void telemetry.shutdown());
  process.once('SIGTERM', () => void telemetry.shutdown());
  await application.listen({ host: '0.0.0.0', port: config.port });
  Logger.log(`Checkout ${config.serviceVersion} listening on ${config.port}.`, 'Bootstrap');
}

void bootstrap();
