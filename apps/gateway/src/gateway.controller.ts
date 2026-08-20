import {
  BadGatewayException,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import {
  injectTraceContext,
  releaseTelemetryAttributes,
  withTelemetrySpan,
} from '@releaseguard/telemetry';
import { SpanKind } from '@opentelemetry/api';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { GATEWAY_CONFIG, ROUTING_STATE } from './gateway.tokens.js';
import {
  InvalidTrafficConfigurationError,
  type ReleaseChannel,
  StaleDeploymentError,
} from './routing-state.js';
import type { RoutingState } from './routing-state.js';
import type { GatewayConfig } from './runtime-config.js';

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

const trafficUpdateSchema = z.object({
  releaseId: z.string().uuid(),
  expectedGeneration: z.number().int().nonnegative(),
  expectedCandidateVersion: z.string().min(1).max(128),
  stablePercentage: z.number().int().min(0).max(100),
  canaryPercentage: z.number().int().min(0).max(100),
});

@Controller()
export class GatewayController {
  constructor(
    @Inject(GATEWAY_CONFIG) private readonly config: GatewayConfig,
    @Inject(ROUTING_STATE) private readonly routingState: RoutingState,
  ) {}

  @Get('health')
  health(): { service: string; status: 'ok'; routing: ReturnType<RoutingState['snapshot']> } {
    return {
      service: 'gateway',
      status: 'ok',
      routing: this.routingState.snapshot(),
    };
  }

  @Post('admin/traffic')
  @HttpCode(200)
  updateTraffic(
    @Req() request: FastifyRequest,
    @Body() body: unknown,
  ): ReturnType<RoutingState['snapshot']> {
    this.assertAdminAuthorization(request);

    const parsed = trafficUpdateSchema.safeParse(body);

    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Invalid traffic update.',
        issues: parsed.error.issues,
      });
    }

    try {
      return this.routingState.update(parsed.data);
    } catch (error) {
      if (error instanceof StaleDeploymentError) {
        throw new ConflictException({ code: 'STALE_DEPLOYMENT', message: error.message });
      }

      if (error instanceof InvalidTrafficConfigurationError) {
        throw new BadRequestException({
          code: 'INVALID_TRAFFIC_CONFIGURATION',
          message: error.message,
        });
      }

      throw error;
    }
  }

  @Post('checkout')
  async checkout(
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
    @Body() body: unknown,
  ): Promise<FastifyReply> {
    const parsed = cartSchema.safeParse(body);

    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Invalid checkout cart.',
        issues: parsed.error.issues,
      });
    }

    const channel = this.routingState.selectChannel();
    const routing = this.routingState.snapshot();
    const targetUrl = channel === 'stable' ? this.config.stableUrl : this.config.canaryUrl;
    const release = {
      channel,
      generation: routing.generation,
      ...(routing.releaseId ? { releaseId: routing.releaseId } : {}),
    };

    return withTelemetrySpan(
      'gateway.checkout',
      {
        attributes: {
          'http.request.method': 'POST',
          'http.route': '/checkout',
          ...releaseTelemetryAttributes(release),
        },
        carrier: request.headers,
        errorContext: release,
        kind: SpanKind.SERVER,
      },
      async () => {
        const upstream = await this.forwardCheckout(targetUrl, channel, routing, parsed.data);

        reply.header('x-releaseguard-channel', channel);
        reply.header('x-releaseguard-generation', String(routing.generation));
        reply.header('x-releaseguard-candidate-version', routing.candidateVersion);

        return reply.code(upstream.status).send(upstream.body);
      },
    );
  }

  private assertAdminAuthorization(request: FastifyRequest): void {
    if (request.headers.authorization !== `Bearer ${this.config.adminToken}`) {
      throw new UnauthorizedException('A valid gateway administration token is required.');
    }
  }

  private async forwardCheckout(
    targetUrl: string,
    channel: ReleaseChannel,
    routing: ReturnType<RoutingState['snapshot']>,
    cart: z.infer<typeof cartSchema>,
  ): Promise<{ status: number; body: unknown }> {
    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'x-releaseguard-channel': channel,
        'x-releaseguard-generation': String(routing.generation),
        'x-releaseguard-internal-token': this.config.internalRoutingToken,
        ...(routing.releaseId ? { 'x-releaseguard-release-id': routing.releaseId } : {}),
      };
      injectTraceContext(headers);

      const response = await fetch(`${targetUrl}/checkout`, {
        method: 'POST',
        headers,
        body: JSON.stringify(cart),
        signal: AbortSignal.timeout(5_000),
      });

      return { status: response.status, body: await response.json() };
    } catch (error) {
      throw new BadGatewayException({
        message: 'Checkout target is unavailable or returned invalid JSON.',
        cause: error instanceof Error ? error.message : 'unknown upstream error',
      });
    }
  }
}
