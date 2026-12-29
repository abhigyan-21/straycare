-- PROPOSED CLEANUP MIGRATION (DO NOT EXECUTE YET)
-- Run ONLY after the Redis OTP migration has been deployed to production,
-- verified stable across all 5 OTP flows, and confirmed that no code or
-- background job references these legacy columns.
--
-- Corresponding Prisma schema change in backend/prisma/schema.prisma:
-- Remove from model User:
--   emailOtp       String?
--   emailOtpExpiry DateTime?
--   phoneOtp       String?
--   phoneOtpExpiry DateTime?

ALTER TABLE "User"
  DROP COLUMN IF EXISTS "emailOtp",
  DROP COLUMN IF EXISTS "emailOtpExpiry",
  DROP COLUMN IF EXISTS "phoneOtp",
  DROP COLUMN IF EXISTS "phoneOtpExpiry";
