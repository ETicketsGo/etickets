-- The provider's actual processing fee is recorded on each payment after it succeeds.
--
-- Additive only: three nullable columns and one index. No existing row is changed: the column
-- is added WITHOUT a default first, so every existing payment keeps processingFeeState NULL and
-- is never read from the provider (no backfill; historical records stay as they were). Only then
-- is the default set, so payments created from this release on start PENDING.
--
-- Rollback: the previous release never reads these columns, so deploying it back needs no SQL.
-- To remove them as well:
--   DROP INDEX IF EXISTS "Payment_processingFeeState_paidAt_idx";
--   ALTER TABLE "Payment" DROP COLUMN IF EXISTS "processingFeeState",
--     DROP COLUMN IF EXISTS "processingFeeAttempts", DROP COLUMN IF EXISTS "processingFeeCheckedAt";
-- Fees already written to "processingFeeMinor" (an existing column) are the provider's own and
-- may stay; the cancellation charge reads them as before.

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "processingFeeState" TEXT;
ALTER TABLE "Payment" ALTER COLUMN "processingFeeState" SET DEFAULT 'PENDING';
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "processingFeeAttempts" INTEGER;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "processingFeeCheckedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Payment_processingFeeState_paidAt_idx" ON "Payment"("processingFeeState", "paidAt");
