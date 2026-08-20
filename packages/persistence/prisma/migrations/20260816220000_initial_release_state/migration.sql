-- Initial durable release state. Generated from the Step 4 schema and kept as
-- the immutable baseline for all later ReleaseGuard migrations.

CREATE SCHEMA IF NOT EXISTS "public";

CREATE TYPE "ReleaseStatus" AS ENUM (
    'CREATED', 'CANARY_DEPLOYING', 'WARMING_UP', 'COLLECTING',
    'ANALYSIS_QUEUED', 'ANALYZING', 'REPORT_READY', 'AWAITING_APPROVAL',
    'PROMOTING', 'PROMOTED', 'ROLLING_BACK', 'ROLLED_BACK', 'FAILED'
);

CREATE TYPE "ReleaseScenario" AS ENUM ('GOOD', 'WARNING', 'BAD');

CREATE TABLE "releases" (
    "id" UUID NOT NULL,
    "service" TEXT NOT NULL,
    "baseline_version" TEXT NOT NULL,
    "candidate_version" TEXT NOT NULL,
    "baseline_image_digest" TEXT NOT NULL,
    "candidate_image_digest" TEXT NOT NULL,
    "commit_sha" TEXT NOT NULL,
    "deployment_generation" INTEGER NOT NULL,
    "canary_percentage" INTEGER NOT NULL,
    "analysis_window_seconds" INTEGER NOT NULL,
    "policy_version" TEXT NOT NULL,
    "policy_snapshot" JSONB NOT NULL,
    "change_summary" TEXT NOT NULL,
    "scenario" "ReleaseScenario",
    "jenkins_build_number" TEXT NOT NULL,
    "jenkins_build_url" TEXT NOT NULL,
    "request_fingerprint" TEXT NOT NULL,
    "status" "ReleaseStatus" NOT NULL DEFAULT 'CREATED',
    "observation_started_at" TIMESTAMP(3),
    "observation_ended_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "releases_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "release_leases" (
    "service" TEXT NOT NULL,
    "release_id" UUID NOT NULL,
    "token" UUID NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "acquired_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "renewed_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "release_leases_pkey" PRIMARY KEY ("service")
);

CREATE TABLE "idempotency_records" (
    "id" UUID NOT NULL,
    "operation" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "request_fingerprint" TEXT NOT NULL,
    "release_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "releases_status_created_at_idx" ON "releases"("status", "created_at");
CREATE UNIQUE INDEX "releases_service_candidate_build_key"
  ON "releases"("service", "candidate_version", "jenkins_build_number");
CREATE UNIQUE INDEX "release_leases_release_id_key" ON "release_leases"("release_id");
CREATE UNIQUE INDEX "release_leases_token_key" ON "release_leases"("token");
CREATE INDEX "release_leases_expires_at_idx" ON "release_leases"("expires_at");
CREATE INDEX "idempotency_records_release_id_idx" ON "idempotency_records"("release_id");
CREATE UNIQUE INDEX "idempotency_records_operation_key"
  ON "idempotency_records"("operation", "idempotency_key");

ALTER TABLE "release_leases"
  ADD CONSTRAINT "release_leases_release_id_fkey"
  FOREIGN KEY ("release_id") REFERENCES "releases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "idempotency_records"
  ADD CONSTRAINT "idempotency_records_release_id_fkey"
  FOREIGN KEY ("release_id") REFERENCES "releases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
