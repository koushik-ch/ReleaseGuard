import { Module } from '@nestjs/common';

import {
  ANALYSIS_QUEUE,
  ANALYSIS_REQUEST_STORE,
  ANALYSIS_SERVICE,
  API_CONFIG,
  PRISMA_DATABASE,
  RELEASE_REPOSITORY,
  RELEASE_SERVICE,
} from './api.tokens.js';
import { AnalysisRequestService } from './analysis-request.service.js';
import { AnalysisRequestStore } from './analysis-request.store.js';
import { HealthController, ReleaseController } from './release.controller.js';
import { ReleaseAnalysisQueue } from './release-analysis.queue.js';
import { ReleaseRepository } from './release.repository.js';
import { ReleaseService } from './release.service.js';
import { PrismaDatabase } from './prisma-database.js';
import { parseApiConfig, type ApiConfig } from './runtime-config.js';

@Module({
  controllers: [HealthController, ReleaseController],
  providers: [
    {
      provide: API_CONFIG,
      useFactory: (): ApiConfig => parseApiConfig(),
    },
    {
      provide: PRISMA_DATABASE,
      inject: [API_CONFIG],
      useFactory: (config: ApiConfig): PrismaDatabase => new PrismaDatabase(config.databaseUrl),
    },
    {
      provide: RELEASE_REPOSITORY,
      inject: [PRISMA_DATABASE, API_CONFIG],
      useFactory: (database: PrismaDatabase, config: ApiConfig): ReleaseRepository =>
        new ReleaseRepository(database, config),
    },
    {
      provide: RELEASE_SERVICE,
      inject: [RELEASE_REPOSITORY],
      useFactory: (repository: ReleaseRepository): ReleaseService => new ReleaseService(repository),
    },
    {
      provide: ANALYSIS_REQUEST_STORE,
      inject: [PRISMA_DATABASE],
      useFactory: (database: PrismaDatabase): AnalysisRequestStore =>
        new AnalysisRequestStore(database),
    },
    {
      provide: ANALYSIS_QUEUE,
      inject: [API_CONFIG],
      useFactory: (config: ApiConfig): ReleaseAnalysisQueue => new ReleaseAnalysisQueue(config),
    },
    {
      provide: ANALYSIS_SERVICE,
      inject: [ANALYSIS_REQUEST_STORE, ANALYSIS_QUEUE],
      useFactory: (
        store: AnalysisRequestStore,
        queue: ReleaseAnalysisQueue,
      ): AnalysisRequestService => new AnalysisRequestService(store, queue),
    },
  ],
})
export class ReleaseGuardApiModule {}
