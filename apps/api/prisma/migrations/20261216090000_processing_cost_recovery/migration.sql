-- The processing fee may RECOVER the payment provider's actual cost instead of a flat percentage
-- (owner, 2026-12-14). Additive only, and behaviour-neutral on deploy:
--   - every market stays FLAT at the rate it has now: "mode" defaults to 'FLAT';
--   - the provider's rates are stored beside it (Razorpay INR 2% + 18% GST on the fee, Stripe USD
--     2.9% + 30c), prefilled for INR and USD and unused until an administrator switches a market
--     to COST_RECOVERY with a reason;
--   - nullable snapshot columns on "Booking" (no default: existing bookings stay NULL = FLAT);
--   - nullable columns on "Payment" for the provider's tax, payment method and international flag,
--     written by the fee recorder from now on. No existing booking or payment row is updated.
--
-- Only the configuration rows of "ProcessingFeeSetting" are updated (their new provider columns
-- filled); no price changes because mode stays 'FLAT'.
--
-- Rollback: the previous release never reads these columns and inserts rows without them
-- (nullable or defaulted), so deploying it back needs no SQL; while it runs every market is
-- priced FLAT. To remove them:
--   ALTER TABLE "ProcessingFeeSetting" DROP COLUMN IF EXISTS "mode",
--     DROP COLUMN IF EXISTS "providerPercentBps", DROP COLUMN IF EXISTS "providerFixedMinor",
--     DROP COLUMN IF EXISTS "providerTaxOnFeeBps";
--   ALTER TABLE "ProcessingFeeSettingChange" DROP COLUMN IF EXISTS "oldMode", DROP COLUMN IF EXISTS "newMode",
--     DROP COLUMN IF EXISTS "oldProviderPercentBps", DROP COLUMN IF EXISTS "oldProviderFixedMinor",
--     DROP COLUMN IF EXISTS "oldProviderTaxOnFeeBps", DROP COLUMN IF EXISTS "newProviderPercentBps",
--     DROP COLUMN IF EXISTS "newProviderFixedMinor", DROP COLUMN IF EXISTS "newProviderTaxOnFeeBps";
--   ALTER TABLE "Booking" DROP COLUMN IF EXISTS "paymentFeeMode", DROP COLUMN IF EXISTS "providerFeeModel",
--     DROP COLUMN IF EXISTS "providerFeeBps", DROP COLUMN IF EXISTS "providerFeeFixedMinor",
--     DROP COLUMN IF EXISTS "providerFeeTaxBps";
--   ALTER TABLE "Payment" DROP COLUMN IF EXISTS "processingFeeTaxMinor",
--     DROP COLUMN IF EXISTS "providerPaymentMethod", DROP COLUMN IF EXISTS "providerInternational";

ALTER TABLE "ProcessingFeeSetting" ADD COLUMN IF NOT EXISTS "mode" TEXT NOT NULL DEFAULT 'FLAT';
ALTER TABLE "ProcessingFeeSetting" ADD COLUMN IF NOT EXISTS "providerPercentBps" INTEGER;
ALTER TABLE "ProcessingFeeSetting" ADD COLUMN IF NOT EXISTS "providerFixedMinor" INTEGER;
ALTER TABLE "ProcessingFeeSetting" ADD COLUMN IF NOT EXISTS "providerTaxOnFeeBps" INTEGER;

DO $$ BEGIN
  ALTER TABLE "ProcessingFeeSetting" ADD CONSTRAINT "ProcessingFeeSetting_mode_check"
    CHECK ("mode" IN ('FLAT', 'COST_RECOVERY'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  -- The same bounds the admin API enforces: 0% to 10%, 0 to 1,000 minor units, tax 0% to 30%.
  ALTER TABLE "ProcessingFeeSetting" ADD CONSTRAINT "ProcessingFeeSetting_provider_check"
    CHECK (("providerPercentBps" IS NULL OR ("providerPercentBps" >= 0 AND "providerPercentBps" <= 1000))
      AND ("providerFixedMinor" IS NULL OR ("providerFixedMinor" >= 0 AND "providerFixedMinor" <= 1000))
      AND ("providerTaxOnFeeBps" IS NULL OR ("providerTaxOnFeeBps" >= 0 AND "providerTaxOnFeeBps" <= 3000)));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- The providers' published standard rates (payments/processing-fee/processing-fee-rates.ts).
UPDATE "ProcessingFeeSetting"
  SET "providerPercentBps" = 200, "providerFixedMinor" = 0, "providerTaxOnFeeBps" = 1800
  WHERE "currency" = 'INR' AND "providerPercentBps" IS NULL;
UPDATE "ProcessingFeeSetting"
  SET "providerPercentBps" = 290, "providerFixedMinor" = 30, "providerTaxOnFeeBps" = 0
  WHERE "currency" = 'USD' AND "providerPercentBps" IS NULL;

-- The history records mode and provider rates from now on (new nullable columns: the
-- append-only trigger fires on row UPDATE/DELETE only, and no row is updated here).
ALTER TABLE "ProcessingFeeSettingChange" ADD COLUMN IF NOT EXISTS "oldMode" TEXT;
ALTER TABLE "ProcessingFeeSettingChange" ADD COLUMN IF NOT EXISTS "newMode" TEXT;
ALTER TABLE "ProcessingFeeSettingChange" ADD COLUMN IF NOT EXISTS "oldProviderPercentBps" INTEGER;
ALTER TABLE "ProcessingFeeSettingChange" ADD COLUMN IF NOT EXISTS "oldProviderFixedMinor" INTEGER;
ALTER TABLE "ProcessingFeeSettingChange" ADD COLUMN IF NOT EXISTS "oldProviderTaxOnFeeBps" INTEGER;
ALTER TABLE "ProcessingFeeSettingChange" ADD COLUMN IF NOT EXISTS "newProviderPercentBps" INTEGER;
ALTER TABLE "ProcessingFeeSettingChange" ADD COLUMN IF NOT EXISTS "newProviderFixedMinor" INTEGER;
ALTER TABLE "ProcessingFeeSettingChange" ADD COLUMN IF NOT EXISTS "newProviderTaxOnFeeBps" INTEGER;

-- The booking's snapshot of what priced its processing fee. No default: existing rows stay NULL.
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "paymentFeeMode" TEXT;
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "providerFeeModel" TEXT;
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "providerFeeBps" INTEGER;
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "providerFeeFixedMinor" INTEGER;
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "providerFeeTaxBps" INTEGER;

-- What the provider states about each payment, recorded with its fee (GitHub issue #779).
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "processingFeeTaxMinor" INTEGER;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "providerPaymentMethod" TEXT;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "providerInternational" BOOLEAN;
