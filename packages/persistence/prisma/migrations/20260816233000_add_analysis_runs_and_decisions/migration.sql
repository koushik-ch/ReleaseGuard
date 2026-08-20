-- Step 5: durable queue claims, normalized metric snapshots, immutable policy
-- decisions, and policy violations. Derived from the shared Prisma schema.

CREATE TYPE "AnalysisRunStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED');
CREATE TYPE "AnalysisFailureKind" AS ENUM ('RETRYABLE', 'NON_RETRYABLE');
CREATE TYPE "Verdict" AS ENUM ('PROMOTE', 'HOLD', 'ROLLBACK', 'INSUFFICIENT_DATA');
CREATE TYPE "PolicyViolationSeverity" AS ENUM ('CRITICAL', 'WARNING', 'INFO');

CREATE TABLE "analysis_runs" (
    "id" UUID NOT NULL,
    "release_id" UUID NOT NULL,
    "queue_job_id" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "processing_attempt" INTEGER NOT NULL DEFAULT 0,
    "status" "AnalysisRunStatus" NOT NULL DEFAULT 'QUEUED',
    "window_start" TIMESTAMP(3) NOT NULL,
    "window_end" TIMESTAMP(3) NOT NULL,
    "telemetry_watermark" TIMESTAMP(3),
    "claimed_at" TIMESTAMP(3),
    "claim_expires_at" TIMESTAMP(3),
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "failure_kind" "AnalysisFailureKind",
    "failure_code" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "analysis_runs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "metric_snapshots" (
    "id" UUID NOT NULL,
    "analysis_run_id" UUID NOT NULL,
    "version" TEXT NOT NULL,
    "request_count" INTEGER NOT NULL,
    "server_error_count" INTEGER NOT NULL,
    "error_rate" DOUBLE PRECISION NOT NULL,
    "p50_latency_ms" DOUBLE PRECISION NOT NULL,
    "p95_latency_ms" DOUBLE PRECISION NOT NULL,
    "p99_latency_ms" DOUBLE PRECISION NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "metric_snapshots_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "policy_violations" (
    "id" UUID NOT NULL,
    "analysis_run_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "severity" "PolicyViolationSeverity" NOT NULL,
    "message" TEXT NOT NULL,
    "observed_value" DOUBLE PRECISION,
    "threshold" DOUBLE PRECISION,
    "unit" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "policy_violations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "release_decisions" (
    "id" UUID NOT NULL,
    "analysis_run_id" UUID NOT NULL,
    "verdict" "Verdict" NOT NULL,
    "risk_score" DOUBLE PRECISION NOT NULL,
    "policy_version" TEXT NOT NULL,
    "reasons" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "release_decisions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "analysis_runs_queue_job_id_key" ON "analysis_runs"("queue_job_id");
CREATE INDEX "analysis_runs_status_claim_expiry_idx"
  ON "analysis_runs"("status", "claim_expires_at");
CREATE UNIQUE INDEX "analysis_runs_release_attempt_key"
  ON "analysis_runs"("release_id", "attempt");
CREATE UNIQUE INDEX "metric_snapshots_run_version_key"
  ON "metric_snapshots"("analysis_run_id", "version");
CREATE UNIQUE INDEX "policy_violations_run_code_key"
  ON "policy_violations"("analysis_run_id", "code");
CREATE UNIQUE INDEX "release_decisions_analysis_run_id_key"
  ON "release_decisions"("analysis_run_id");

ALTER TABLE "analysis_runs"
  ADD CONSTRAINT "analysis_runs_release_id_fkey"
  FOREIGN KEY ("release_id") REFERENCES "releases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "metric_snapshots"
  ADD CONSTRAINT "metric_snapshots_analysis_run_id_fkey"
  FOREIGN KEY ("analysis_run_id") REFERENCES "analysis_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "policy_violations"
  ADD CONSTRAINT "policy_violations_analysis_run_id_fkey"
  FOREIGN KEY ("analysis_run_id") REFERENCES "analysis_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "release_decisions"
  ADD CONSTRAINT "release_decisions_analysis_run_id_fkey"
  FOREIGN KEY ("analysis_run_id") REFERENCES "analysis_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
