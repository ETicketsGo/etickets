-- Test events: a super admin can flag an event as a test, then archive or permanently delete it.
-- Additive only: three nullable columns and one partial index. No existing row is changed, no
-- backfill, and the previous release never reads the new columns.

-- AlterTable
ALTER TABLE "Event" ADD COLUMN IF NOT EXISTS "testMarkedAt" TIMESTAMP(3);
ALTER TABLE "Event" ADD COLUMN IF NOT EXISTS "testMarkedByUserId" TEXT;
ALTER TABLE "Event" ADD COLUMN IF NOT EXISTS "testReason" TEXT;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Event_testMarkedAt_idx" ON "Event"("testMarkedAt");
