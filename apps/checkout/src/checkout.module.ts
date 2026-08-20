import { Module } from '@nestjs/common';

import { CheckoutController } from './checkout.controller.js';
import { CheckoutService } from './checkout.service.js';
import { parseCheckoutConfig, type CheckoutConfig } from './runtime-config.js';
import { CHECKOUT_CONFIG, CHECKOUT_SERVICE } from './checkout.tokens.js';

export { CHECKOUT_CONFIG, CHECKOUT_SERVICE } from './checkout.tokens.js';

@Module({
  controllers: [CheckoutController],
  providers: [
    {
      provide: CHECKOUT_CONFIG,
      useFactory: (): CheckoutConfig => parseCheckoutConfig(),
    },
    {
      provide: CHECKOUT_SERVICE,
      inject: [CHECKOUT_CONFIG],
      useFactory: (config: CheckoutConfig): CheckoutService => new CheckoutService(config),
    },
  ],
})
export class CheckoutModule {}
