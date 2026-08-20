import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import {
  releaseTelemetryAttributes,
  setTelemetryAttributes,
  withTelemetrySpan,
  type ReleaseTelemetryContext,
} from '@releaseguard/telemetry';
import { SpanKind } from '@opentelemetry/api';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import type { CheckoutService, ReleaseRequestContext } from './checkout.service.js';
import type { CheckoutConfig } from './runtime-config.js';
import { CHECKOUT_CONFIG, CHECKOUT_SERVICE } from './checkout.tokens.js';

const cartSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().min(1).max(64),
        quantity: z.number().int().min(1).max(10),
      }),
    )
    .min(1)
    .max(10),
});

function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

@Controller()
export class CheckoutController {
  constructor(
    @Inject(CHECKOUT_CONFIG) private readonly config: CheckoutConfig,
    @Inject(CHECKOUT_SERVICE) private readonly checkoutService: CheckoutService,
  ) {}

  @Get('health')
  health(): { service: string; scenario: string; status: 'ok'; version: string } {
    return {
      service: 'checkout-service',
      scenario: this.config.scenario,
      status: 'ok',
      version: this.config.serviceVersion,
    };
  }

  @Get('identity')
  identity(): { scenario: string; service: string; version: string } {
    return {
      service: 'checkout-service',
      scenario: this.config.scenario,
      version: this.config.serviceVersion,
    };
  }

  @Post('checkout')
  async checkout(
    @Req() request: FastifyRequest,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const trusted =
      headerValue(request.headers['x-releaseguard-internal-token']) ===
      this.config.internalRoutingToken;
    const release = trusted ? telemetryReleaseFromHeaders(request) : {};

    return withTelemetrySpan(
      'checkout.request',
      {
        attributes: { 'http.request.method': 'POST', 'http.route': '/checkout' },
        carrier: request.headers,
        errorContext: release,
        kind: SpanKind.SERVER,
      },
      async span => {
        if (!trusted) {
          throw new UnauthorizedException(
            'Checkout requests must come through the trusted gateway.',
          );
        }

        setTelemetryAttributes(span, releaseTelemetryAttributes(release));
        const parsed = cartSchema.safeParse(body);

        if (!parsed.success) {
          throw new BadRequestException({
            message: 'Invalid checkout cart.',
            issues: parsed.error.issues,
          });
        }

        return this.checkoutService.checkout(parsed.data.items, releaseRequestFromHeaders(request));
      },
    );
  }
}

function telemetryReleaseFromHeaders(request: FastifyRequest): ReleaseTelemetryContext {
  const channel = headerValue(request.headers['x-releaseguard-channel']);
  const generation = headerValue(request.headers['x-releaseguard-generation']);
  const releaseId = headerValue(request.headers['x-releaseguard-release-id']);

  return {
    ...(channel ? { channel } : {}),
    ...(generation ? { generation } : {}),
    ...(releaseId ? { releaseId } : {}),
  };
}

function releaseRequestFromHeaders(request: FastifyRequest): ReleaseRequestContext {
  return {
    channel: headerValue(request.headers['x-releaseguard-channel']),
    generation: headerValue(request.headers['x-releaseguard-generation']),
    releaseId: headerValue(request.headers['x-releaseguard-release-id']),
  };
}
