import { Module } from '@nestjs/common';

import { InventoryController } from './inventory.controller.js';
import { InventoryService } from './inventory.service.js';
import { parseInventoryConfig, type InventoryConfig } from './runtime-config.js';
import { INVENTORY_CONFIG, INVENTORY_SERVICE } from './inventory.tokens.js';

export { INVENTORY_CONFIG, INVENTORY_SERVICE } from './inventory.tokens.js';

@Module({
  controllers: [InventoryController],
  providers: [
    {
      provide: INVENTORY_CONFIG,
      useFactory: (): InventoryConfig => parseInventoryConfig(),
    },
    {
      provide: INVENTORY_SERVICE,
      inject: [INVENTORY_CONFIG],
      useFactory: (config: InventoryConfig): InventoryService => new InventoryService(config),
    },
  ],
})
export class InventoryModule {}
