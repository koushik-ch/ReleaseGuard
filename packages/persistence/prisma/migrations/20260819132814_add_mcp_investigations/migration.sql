-- CreateEnum
CREATE TYPE "EvidenceType" AS ENUM ('METRIC', 'POLICY', 'DECISION', 'METADATA', 'OPERATION', 'SLOW_OPERATION', 'ERROR_SIGNATURE');

-- CreateEnum
CREATE TYPE "InvestigationStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'UNAVAILABLE', 'FAILED_VALIDATION');

-- CreateEnum
CREATE TYPE "InvestigationToolStatus" AS ENUM ('SUCCEEDED', 'DENIED', 'FAILED');

-- CreateTable
CREATE TABLE "evidence" (
    "id" UUID NOT NULL,
    "analysis_run_id" UUID NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "type" "EvidenceType" NOT NULL,
    "title" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "evidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "investigation_reports" (
    "id" UUID NOT NULL,
    "analysis_run_id" UUID NOT NULL,
    "status" "InvestigationStatus" NOT NULL DEFAULT 'QUEUED',
    "provider" TEXT NOT NULL,
    "model" TEXT,
    "prompt_version" TEXT NOT NULL,
    "summary" TEXT,
    "probable_cause" TEXT,
    "confidence" TEXT,
    "recommended_action" TEXT,
    "failure_code" TEXT,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "investigation_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "investigation_claims" (
    "id" UUID NOT NULL,
    "investigation_report_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "confidence" TEXT NOT NULL,
    "evidence_ids" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_claims_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "investigation_tool_calls" (
    "id" UUID NOT NULL,
    "investigation_report_id" UUID NOT NULL,
    "tool_name" TEXT NOT NULL,
    "status" "InvestigationToolStatus" NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "result_bytes" INTEGER NOT NULL,
    "evidence_ids" JSONB NOT NULL,
    "failure_code" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_tool_calls_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "evidence_run_created_at_idx" ON "evidence"("analysis_run_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "evidence_run_fingerprint_key" ON "evidence"("analysis_run_id", "fingerprint");

-- CreateIndex
CREATE UNIQUE INDEX "investigation_reports_analysis_run_id_key" ON "investigation_reports"("analysis_run_id");

-- CreateIndex
CREATE INDEX "investigation_reports_status_created_at_idx" ON "investigation_reports"("status", "created_at");

-- CreateIndex
CREATE INDEX "investigation_claims_report_created_at_idx" ON "investigation_claims"("investigation_report_id", "created_at");

-- CreateIndex
CREATE INDEX "investigation_tool_calls_report_created_at_idx" ON "investigation_tool_calls"("investigation_report_id", "created_at");

-- AddForeignKey
ALTER TABLE "evidence" ADD CONSTRAINT "evidence_analysis_run_id_fkey" FOREIGN KEY ("analysis_run_id") REFERENCES "analysis_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investigation_reports" ADD CONSTRAINT "investigation_reports_analysis_run_id_fkey" FOREIGN KEY ("analysis_run_id") REFERENCES "analysis_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investigation_claims" ADD CONSTRAINT "investigation_claims_investigation_report_id_fkey" FOREIGN KEY ("investigation_report_id") REFERENCES "investigation_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investigation_tool_calls" ADD CONSTRAINT "investigation_tool_calls_investigation_report_id_fkey" FOREIGN KEY ("investigation_report_id") REFERENCES "investigation_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;
