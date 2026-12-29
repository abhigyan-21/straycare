-- PROPOSED ADDITIVE MIGRATION (DO NOT EXECUTE WITHOUT APPROVAL)
-- Adds explicit SIMULATED_DEMO status to DonationStatus so demo/mock donations
-- are cleanly separated from real WEBHOOK_VERIFIED and SELF_REPORTED donations.
--
-- Corresponding Prisma schema change in backend/prisma/schema.prisma:
-- enum DonationStatus {
--   INITIATED
--   WEBHOOK_VERIFIED
--   REJECTED
--   SELF_REPORTED
--   SIMULATED_DEMO
-- }

ALTER TYPE "DonationStatus" ADD VALUE IF NOT EXISTS 'SIMULATED_DEMO';

-- Optional performance/auth index additions for AnimalReport lookups:
CREATE INDEX IF NOT EXISTS "AnimalReport_assignedRescuerId_idx" ON "AnimalReport"("assignedRescuerId");
CREATE INDEX IF NOT EXISTS "AnimalReport_assignedPartnerId_idx" ON "AnimalReport"("assignedPartnerId");
