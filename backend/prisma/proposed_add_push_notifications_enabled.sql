-- Proposed Migration: Add user-level push notification preference
-- Do NOT execute against production without explicit approval.

ALTER TABLE "User"
ADD COLUMN IF NOT EXISTS "pushNotificationsEnabled" BOOLEAN NOT NULL DEFAULT true;
