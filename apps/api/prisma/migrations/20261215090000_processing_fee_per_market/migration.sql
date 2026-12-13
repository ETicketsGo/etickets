-- The payment processing fee buyers pay becomes a per-market setting (percent + optional fixed
-- part per booking), changed through the admin fee management with a recorded history.
--
-- Additive only, and behaviour-neutral on deploy:
--   - two new tables;
--   - INR and USD are seeded at today's rate (200 bps = 2%, no fixed part), so no price changes
--     until an administrator sets a new rate;
--   - two nullable columns on "Booking", added WITHOUT a default: every existing booking keeps
--     NULL (read as "priced at 200 bps, no fixed part", which is what it was). No existing
--     booking or payment row is updated by this migration.
--
-- Rollback: the previous release never reads these tables or columns and inserts bookings
-- without them (nullable, no default), so deploying it back needs no SQL. While the older release
-- runs, every booking is priced at the old constant 2% whatever the table says. To remove them:
--   DROP TRIGGER IF EXISTS "ProcessingFeeSettingChange_append_only" ON "ProcessingFeeSettingChange";
--   DROP FUNCTION IF EXISTS "processing_fee_setting_change_append_only"();
--   DROP TABLE IF EXISTS "ProcessingFeeSettingChange";
--   DROP TABLE IF EXISTS "ProcessingFeeSetting";
--   ALTER TABLE "Booking" DROP COLUMN IF EXISTS "paymentFeeBps",
--     DROP COLUMN IF EXISTS "paymentFeeFixedMinor";
-- (Dropping the booking columns loses the rate snapshot of bookings made meanwhile; their charged
-- amounts live in "paymentFeeMinor" and are unaffected.)

-- CreateTable
CREATE TABLE IF NOT EXISTS "ProcessingFeeSetting" (
    "currency" TEXT NOT NULL,
    "percentBps" INTEGER NOT NULL,
    "fixedMinor" INTEGER NOT NULL DEFAULT 0,
    "updatedByUserId" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProcessingFeeSetting_pkey" PRIMARY KEY ("currency"),
    -- The same bounds the admin API enforces: 0% to 10%, a fixed part of 0 to 1,000 minor units.
    CONSTRAINT "ProcessingFeeSetting_percentBps_check" CHECK ("percentBps" >= 0 AND "percentBps" <= 1000),
    CONSTRAINT "ProcessingFeeSetting_fixedMinor_check" CHECK ("fixedMinor" >= 0 AND "fixedMinor" <= 1000)
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "ProcessingFeeSettingChange" (
    "id" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "oldPercentBps" INTEGER,
    "oldFixedMinor" INTEGER,
    "newPercentBps" INTEGER NOT NULL,
    "newFixedMinor" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "actorUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProcessingFeeSettingChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ProcessingFeeSettingChange_currency_createdAt_idx" ON "ProcessingFeeSettingChange"("currency", "createdAt");

-- The history cannot be rewritten: no UPDATE, no DELETE, by anybody.
CREATE OR REPLACE FUNCTION "processing_fee_setting_change_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ProcessingFeeSettingChange is append-only: % refused', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "ProcessingFeeSettingChange_append_only" ON "ProcessingFeeSettingChange";
CREATE TRIGGER "ProcessingFeeSettingChange_append_only"
  BEFORE UPDATE OR DELETE ON "ProcessingFeeSettingChange"
  FOR EACH ROW EXECUTE FUNCTION "processing_fee_setting_change_append_only"();

-- Today's rate for the two live markets, and one history row saying where it came from. A
-- market already present (a re-run) is left as it is.
WITH seeded AS (
  INSERT INTO "ProcessingFeeSetting" ("currency", "percentBps", "fixedMinor", "reason", "updatedAt")
  VALUES
    ('INR', 200, 0, 'Seeded at deploy: the rate every booking had before it was configurable.', CURRENT_TIMESTAMP),
    ('USD', 200, 0, 'Seeded at deploy: the rate every booking had before it was configurable.', CURRENT_TIMESTAMP)
  ON CONFLICT ("currency") DO NOTHING
  RETURNING "currency", "percentBps", "fixedMinor", "reason"
)
INSERT INTO "ProcessingFeeSettingChange" ("id", "currency", "newPercentBps", "newFixedMinor", "reason")
SELECT 'seed-processing-fee-' || lower("currency"), "currency", "percentBps", "fixedMinor", "reason"
FROM seeded;

-- AlterTable: the rate snapshot on new bookings. No default, so existing rows stay NULL.
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "paymentFeeBps" INTEGER;
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "paymentFeeFixedMinor" INTEGER;
