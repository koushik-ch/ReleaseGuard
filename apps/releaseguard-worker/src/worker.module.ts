import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { createClient } from '@clickhouse/client';
import { PrismaDatabase } from '@releaseguard/persistence';

import { AnalysisProcessor } from './analysis.processor.js';
import { PrismaAnalysisStore } from './analysis.store.js';
import { ReleaseAnalysisService } from './analysis.service.js';
import { InvestigationProcessor } from './investigation.processor.js';
import {
  DisabledInvestigationProvider,
  FixtureInvestigationProvider,
  OpenAiResponsesInvestigationProvider,
} from './investigation.provider.js';
import { ReleaseInvestigationQueue } from './investigation.queue.js';
import {
  InvestigationRequestService,
  ReleaseInvestigationService,
} from './investigation.service.js';
import { PrismaInvestigationStore } from './investigation.store.js';
import { PostgreSqlRunbookRepository } from './runbook.repository.js';
import { ClickHouseTelemetryRepository } from './telemetry.repository.js';
import {
  ANALYZE_JOB_NAME,
  DEFAULT_ANALYSIS_BACKOFF_MS,
  DEFAULT_ANALYSIS_JOB_ATTEMPTS,
  RELEASE_INVESTIGATION_QUEUE,
  RELEASE_ANALYSIS_QUEUE,
} from './worker.constants.js';
import {
  ANALYSIS_SERVICE,
  ANALYSIS_STORE,
  INVESTIGATION_QUEUE,
  INVESTIGATION_REQUEST_SERVICE,
  INVESTIGATION_SERVICE,
  INVESTIGATION_STORE,
  RUNBOOK_REPOSITORY,
  TELEMETRY_REPOSITORY,
  WORKER_CONFIG,
  WORKER_DATABASE,
} from './worker.tokens.js';
import { parseWorkerConfig, redisConnectionOptions, type WorkerConfig } from './runtime-config.js';

const workerConfig = parseWorkerConfig();

@Module({
  imports: [
    BullModule.forRoot({ connection: redisConnectionOptions(workerConfig) }),
    BullModule.registerQueue({
      defaultJobOptions: {
        attempts: DEFAULT_ANALYSIS_JOB_ATTEMPTS,
        backoff: { delay: DEFAULT_ANALYSIS_BACKOFF_MS, type: 'exponential' },
        removeOnComplete: false,
        removeOnFail: false,
      },
      name: RELEASE_ANALYSIS_QUEUE,
    }),
    BullModule.registerQueue({ name: RELEASE_INVESTIGATION_QUEUE }),
  ],
  providers: [
    AnalysisProcessor,
    InvestigationProcessor,
    {
      provide: WORKER_CONFIG,
      useValue: workerConfig,
    },
    {
      provide: WORKER_DATABASE,
      inject: [WORKER_CONFIG],
      useFactory: (config: WorkerConfig): PrismaDatabase => new PrismaDatabase(config.databaseUrl),
    },
    {
      provide: TELEMETRY_REPOSITORY,
      inject: [WORKER_CONFIG],
      useFactory: (config: WorkerConfig): ClickHouseTelemetryRepository =>
        new ClickHouseTelemetryRepository(
          createClient({
            database: config.clickhouseDatabase,
            password: config.clickhousePassword,
            url: config.clickhouseUrl,
            username: config.clickhouseUsername,
          }),
          config,
        ),
    },
    {
      provide: ANALYSIS_STORE,
      inject: [WORKER_DATABASE, WORKER_CONFIG],
      useFactory: (database: PrismaDatabase, config: WorkerConfig): PrismaAnalysisStore =>
        new PrismaAnalysisStore(database, config),
    },
    {
      provide: ANALYSIS_SERVICE,
      inject: [ANALYSIS_STORE, TELEMETRY_REPOSITORY, INVESTIGATION_REQUEST_SERVICE],
      useFactory: (
        store: PrismaAnalysisStore,
        telemetry: ClickHouseTelemetryRepository,
        investigations: InvestigationRequestService,
      ): ReleaseAnalysisService => new ReleaseAnalysisService(store, telemetry, investigations),
    },
    {
      provide: INVESTIGATION_STORE,
      inject: [WORKER_DATABASE, WORKER_CONFIG],
      useFactory: (database: PrismaDatabase, config: WorkerConfig): PrismaInvestigationStore =>
        new PrismaInvestigationStore(database, config.aiProvider, config.aiModel),
    },
    {
      provide: RUNBOOK_REPOSITORY,
      inject: [WORKER_DATABASE],
      useFactory: (database: PrismaDatabase): PostgreSqlRunbookRepository =>
        new PostgreSqlRunbookRepository(database),
    },
    {
      provide: INVESTIGATION_QUEUE,
      inject: [WORKER_CONFIG],
      useFactory: (config: WorkerConfig): ReleaseInvestigationQueue =>
        new ReleaseInvestigationQueue(config),
    },
    {
      provide: INVESTIGATION_REQUEST_SERVICE,
      inject: [INVESTIGATION_STORE, INVESTIGATION_QUEUE],
      useFactory: (
        store: PrismaInvestigationStore,
        queue: ReleaseInvestigationQueue,
      ): InvestigationRequestService => new InvestigationRequestService(store, queue),
    },
    {
      provide: INVESTIGATION_SERVICE,
      inject: [INVESTIGATION_STORE, TELEMETRY_REPOSITORY, RUNBOOK_REPOSITORY, WORKER_CONFIG],
      useFactory: (
        store: PrismaInvestigationStore,
        telemetry: ClickHouseTelemetryRepository,
        runbooks: PostgreSqlRunbookRepository,
        config: WorkerConfig,
      ): ReleaseInvestigationService =>
        new ReleaseInvestigationService(
          {
            provider: providerFor(config),
            runbooks,
            store,
            telemetry,
          },
          config,
        ),
    },
  ],
})
export class ReleaseGuardWorkerModule {}

function providerFor(config: WorkerConfig) {
  if (config.aiProvider === 'fixture') {
    return new FixtureInvestigationProvider();
  }

  if (config.aiProvider === 'openai' && config.aiApiKey && config.aiModel) {
    return new OpenAiResponsesInvestigationProvider(config.aiApiKey, config.aiModel);
  }

  return new DisabledInvestigationProvider();
}

export { ANALYZE_JOB_NAME };
