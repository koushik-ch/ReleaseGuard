import { BadGatewayException, Injectable } from '@nestjs/common';
import { injectTraceContext } from '@releaseguard/telemetry';

import type { CheckoutConfig } from './runtime-config.js';
import { checkoutScenarioProfile } from './scenario.js';

export interface CartItem {
  productId: string;
  quantity: number;
}

export interface ReleaseRequestContext {
  channel: string | undefined;
  generation: string | undefined;
  releaseId: string | undefined;
}

interface InventoryItem {
  id: string;
  priceCents: number;
  productId: string;
  quantityAvailable: number;
}

@Injectable()
export class CheckoutService {
  constructor(private readonly config: CheckoutConfig) {}

  async checkout(
    items: CartItem[],
    release: ReleaseRequestContext,
  ): Promise<Record<string, unknown>> {
    const productIds = items.map(item => item.productId);
    const inventory = await this.lookupInventory(productIds, release);

    return {
      orderId: crypto.randomUUID(),
      service: 'checkout-service',
      version: this.config.serviceVersion,
      scenario: this.config.scenario,
      release,
      itemCount: items.reduce((total, item) => total + item.quantity, 0),
      inventory,
    };
  }

  private async lookupInventory(
    productIds: string[],
    release: ReleaseRequestContext,
  ): Promise<InventoryItem[]> {
    const profile = checkoutScenarioProfile(this.config.scenario);

    if (profile.additionalDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, profile.additionalDelayMs));
    }

    if (profile.usesSequentialInventoryLookup) {
      const inventory: InventoryItem[] = [];

      for (const productId of productIds) {
        inventory.push(
          await this.fetchJson<InventoryItem>(
            `/inventory/${encodeURIComponent(productId)}`,
            release,
          ),
        );
      }

      return inventory;
    }

    return this.fetchJson<InventoryItem[]>('/inventory/batch', release, {
      method: 'POST',
      body: JSON.stringify({ productIds }),
    });
  }

  private async fetchJson<T>(
    path: string,
    release: ReleaseRequestContext,
    options: Pick<RequestInit, 'body' | 'method'> = {},
  ): Promise<T> {
    try {
      const headers: Record<string, string> = {
        ...(options.body ? { 'content-type': 'application/json' } : {}),
        ...(release.channel ? { 'x-releaseguard-channel': release.channel } : {}),
        ...(release.generation ? { 'x-releaseguard-generation': release.generation } : {}),
        ...(release.releaseId ? { 'x-releaseguard-release-id': release.releaseId } : {}),
      };
      injectTraceContext(headers);
      const response = await fetch(`${this.config.inventoryUrl}${path}`, {
        ...options,
        headers,
        signal: AbortSignal.timeout(3_000),
      });

      if (!response.ok) {
        throw new Error(`Inventory returned HTTP ${response.status}.`);
      }

      return (await response.json()) as T;
    } catch (error) {
      throw new BadGatewayException({
        message: 'Inventory service is unavailable.',
        cause: error instanceof Error ? error.message : 'unknown inventory error',
      });
    }
  }
}
