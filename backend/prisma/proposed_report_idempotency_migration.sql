-- PROPOSED ADDITIVE MIGRATION (DO NOT EXECUTE WITHOUT APPROVAL)
-- Adds a nullable unique assessmentId column on AnimalReport for durable
-- PostgreSQL-level duplicate submission prevention even if Redis consumption
-- fails immediately after report commit.

ALTER TABLE "AnimalReport"
  ADD COLUMN IF NOT EXISTS "clientAssessmentId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "AnimalReport_clientAssessmentId_key"
  ON "AnimalReport"("clientAssessmentId");
