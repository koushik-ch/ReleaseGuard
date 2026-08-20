import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import {
  releaseTelemetryAttributes,
  withTelemetrySpan,
  type ReleaseTelemetryContext,
} from '@releaseguard/telemetry';
import { SpanKind } from '@opentelemetry/api';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import type { InventoryItem, InventoryService } from './inventory.service.js';
import type { InventoryConfig } from './runtime-config.js';
import { INVENTORY_CONFIG, INVENTORY_SERVICE } from './inventory.tokens.js';

const batchSchema = z.object({
  productIds: z.array(z.string().min(1).max(64)).min(1).max(10),
});

@Controller('inventory')
export class InventoryController {
  constructor(
    @Inject(INVENTORY_CONFIG) private readonly config: InventoryConfig,
    @Inject(INVENTORY_SERVICE) private readonly inventoryService: InventoryService,
  ) {}

  @Get('health')
  health(): { service: string; status: 'ok'; version: string } {
    return { service: 'inventory-service', status: 'ok', version: this.config.serviceVersion };
  }

  @Get(':productId')
  singleLookup(
    @Req() request: FastifyRequest,
    @Param('productId') productId: string,
  ): Promise<InventoryItem> {
    const release = releaseContextFromHeaders(request);

    return withTelemetrySpan(
      'inventory.single_lookup',
      {
        attributes: {
          'http.request.method': 'GET',
          'http.route': '/inventory/:productId',
          'inventory.item_count': 1,
          ...releaseTelemetryAttributes(release),
        },
        carrier: request.headers,
        errorContext: release,
        kind: SpanKind.SERVER,
      },
      () => this.inventoryService.singleLookup(productId),
    );
  }

  @Post('batch')
  batchLookup(@Req() request: FastifyRequest, @Body() body: unknown): Promise<InventoryItem[]> {
    const parsed = batchSchema.safeParse(body);

    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Invalid inventory batch.',
        issues: parsed.error.issues,
      });
    }

    const release = releaseContextFromHeaders(request);

    return withTelemetrySpan(
      'inventory.batch_lookup',
      {
        attributes: {
          'http.request.method': 'POST',
          'http.route': '/inventory/batch',
          'inventory.item_count': parsed.data.productIds.length,
          ...releaseTelemetryAttributes(release),
        },
        carrier: request.headers,
        errorContext: release,
        kind: SpanKind.SERVER,
      },
      () => this.inventoryService.batchLookup(parsed.data.productIds),
    );
  }
}

function releaseContextFromHeaders(request: FastifyRequest): ReleaseTelemetryContext {
  const channel = headerValue(request.headers['x-releaseguard-channel']);
  const generation = headerValue(request.headers['x-releaseguard-generation']);
  const releaseId = headerValue(request.headers['x-releaseguard-release-id']);

  return {
    ...(channel ? { channel } : {}),
    ...(generation ? { generation } : {}),
    ...(releaseId ? { releaseId } : {}),
  };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
