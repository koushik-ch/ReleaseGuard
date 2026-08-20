import { Module } from '@nestjs/common';

import { GatewayController } from './gateway.controller.js';
import { parseGatewayConfig, type GatewayConfig } from './runtime-config.js';
import { RoutingState } from './routing-state.js';
import { GATEWAY_CONFIG, ROUTING_STATE } from './gateway.tokens.js';

export { GATEWAY_CONFIG, ROUTING_STATE } from './gateway.tokens.js';

@Module({
  controllers: [GatewayController],
  providers: [
    {
      provide: GATEWAY_CONFIG,
      useFactory: (): GatewayConfig => parseGatewayConfig(),
    },
    {
      provide: ROUTING_STATE,
      inject: [GATEWAY_CONFIG],
      useFactory: (config: GatewayConfig): RoutingState => new RoutingState(config.initialRouting),
    },
  ],
})
export class GatewayModule {}
