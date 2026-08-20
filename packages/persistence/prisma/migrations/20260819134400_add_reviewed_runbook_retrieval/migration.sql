-- CreateTable
CREATE TABLE "knowledge_documents" (
    "id" UUID NOT NULL,
    "source_id" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "service" TEXT NOT NULL,
    "tags" JSONB NOT NULL,
    "owner" TEXT NOT NULL,
    "last_reviewed" DATE NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "knowledge_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "knowledge_chunks" (
    "id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "content_hash" TEXT NOT NULL,
    "heading" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "knowledge_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "runbook_citations" (
    "id" UUID NOT NULL,
    "investigation_report_id" UUID NOT NULL,
    "knowledge_chunk_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "runbook_citations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "knowledge_documents_service_created_at_idx" ON "knowledge_documents"("service", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "knowledge_documents_source_hash_key" ON "knowledge_documents"("source_id", "content_hash");

-- CreateIndex
CREATE INDEX "knowledge_chunks_document_created_at_idx" ON "knowledge_chunks"("document_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "knowledge_chunks_document_ordinal_key" ON "knowledge_chunks"("document_id", "ordinal");

-- CreateIndex
CREATE INDEX "runbook_citations_chunk_created_at_idx" ON "runbook_citations"("knowledge_chunk_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "runbook_citations_report_chunk_key" ON "runbook_citations"("investigation_report_id", "knowledge_chunk_id");

-- AddForeignKey
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "knowledge_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runbook_citations" ADD CONSTRAINT "runbook_citations_investigation_report_id_fkey" FOREIGN KEY ("investigation_report_id") REFERENCES "investigation_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runbook_citations" ADD CONSTRAINT "runbook_citations_knowledge_chunk_id_fkey" FOREIGN KEY ("knowledge_chunk_id") REFERENCES "knowledge_chunks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
