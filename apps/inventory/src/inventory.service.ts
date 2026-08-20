import { Injectable, NotFoundException } from '@nestjs/common';

import type { InventoryConfig } from './runtime-config.js';

export interface InventoryItem {
  id: string;
  priceCents: number;
  productId: string;
  quantityAvailable: number;
}

@Injectable()
export class InventoryService {
  constructor(private readonly config: InventoryConfig) {}

  async batchLookup(productIds: string[]): Promise<InventoryItem[]> {
    await this.delay();
    return productIds.map(productId => this.getProduct(productId));
  }

  async singleLookup(productId: string): Promise<InventoryItem> {
    await this.delay();
    return this.getProduct(productId);
  }

  private getProduct(productId: string): InventoryItem {
    if (!/^sku-[a-z0-9-]{1,56}$/i.test(productId)) {
      throw new NotFoundException(`Unknown product ${productId}.`);
    }

    const suffix = Array.from(productId).reduce(
      (total, character) => total + character.charCodeAt(0),
      0,
    );

    return {
      id: `inventory-${productId}`,
      priceCents: 1_000 + (suffix % 2_500),
      productId,
      quantityAvailable: 5 + (suffix % 20),
    };
  }

  private async delay(): Promise<void> {
    if (this.config.delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.config.delayMs));
    }
  }
}
