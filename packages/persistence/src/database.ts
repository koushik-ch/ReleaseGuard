import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from './generated/prisma/client.js';

/** Shared Prisma 7 PostgreSQL client for the API and asynchronous worker. */
export class PrismaDatabase {
  public readonly client: PrismaClient;

  public constructor(databaseUrl: string) {
    this.client = new PrismaClient({ adapter: new PrismaPg(databaseUrl) });
  }

  connect(): Promise<void> {
    return this.client.$connect();
  }

  disconnect(): Promise<void> {
    return this.client.$disconnect();
  }
}
