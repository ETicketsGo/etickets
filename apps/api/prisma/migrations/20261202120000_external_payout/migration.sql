-- External payouts: a payment already made to an organizer outside the console, recorded
-- against specific bookings with its evidence; plus the last provider-funds check per organizer.
-- Additive only. An older release never selects the new column or tables; an EXTERNAL payout
-- reads to it as an ordinary PAID payout with allocations, so a rollback pays nobody twice.

-- CreateEnum
CREATE TYPE "PayoutOrigin" AS ENUM ('LEDGER', 'EXTERNAL');
CREATE TYPE "ExternalPayoutMethod" AS ENUM ('UPI', 'PHONEPE', 'NEFT', 'IMPS', 'RTGS', 'BANK_TRANSFER', 'OTHER');
CREATE TYPE "ExternalPayoutFunding" AS ENUM ('COMPANY', 'OWNER_FUNDED');

-- AlterTable
ALTER TABLE "Payout" ADD COLUMN "origin" "PayoutOrigin" NOT NULL DEFAULT 'LEDGER';

-- CreateTable
CREATE TABLE "ExternalPayoutRecord" (
    "payoutId" TEXT NOT NULL,
    "method" "ExternalPayoutMethod" NOT NULL,
    "methodDetail" TEXT,
    "reference" TEXT NOT NULL,
    "referenceKey" TEXT NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "fundingSource" "ExternalPayoutFunding" NOT NULL,
    "beneficiaryName" TEXT NOT NULL,
    "beneficiaryAccount" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "recordedById" TEXT NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reimbursedAt" TIMESTAMP(3),
    "reimbursementReference" TEXT,
    "reimbursedById" TEXT,

    CONSTRAINT "ExternalPayoutRecord_pkey" PRIMARY KEY ("payoutId"),
    CONSTRAINT "ExternalPayoutRecord_amount_positive" CHECK ("amountMinor" > 0)
);

CREATE TABLE "ExternalPayoutReceipt" (
    "id" TEXT NOT NULL,
    "uploadedById" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "bytes" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExternalPayoutReceipt_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ProviderFundsCheck" (
    "organizationId" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "checkedById" TEXT,
    "paymentCount" INTEGER NOT NULL,
    "settledCount" INTEGER NOT NULL,
    "settledMinor" INTEGER NOT NULL,
    "pendingMinor" INTEGER NOT NULL,
    "unknownMinor" INTEGER NOT NULL,

    CONSTRAINT "ProviderFundsCheck_pkey" PRIMARY KEY ("organizationId","currency")
);

-- CreateIndex
CREATE UNIQUE INDEX "ExternalPayoutRecord_referenceKey_key" ON "ExternalPayoutRecord"("referenceKey");
CREATE UNIQUE INDEX "ExternalPayoutRecord_receiptId_key" ON "ExternalPayoutRecord"("receiptId");
CREATE INDEX "ExternalPayoutRecord_fundingSource_reimbursedAt_idx" ON "ExternalPayoutRecord"("fundingSource", "reimbursedAt");

-- AddForeignKey
ALTER TABLE "ExternalPayoutRecord" ADD CONSTRAINT "ExternalPayoutRecord_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "Payout"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ExternalPayoutRecord" ADD CONSTRAINT "ExternalPayoutRecord_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "ExternalPayoutReceipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Immutable evidence. A record's facts never change after it is written; the only update allowed
-- is setting an owner-funded advance's reimbursement, once. A receipt never changes at all.
CREATE OR REPLACE FUNCTION "external_payout_record_immutable"() RETURNS trigger AS $$
BEGIN
  IF NEW."payoutId" IS DISTINCT FROM OLD."payoutId"
     OR NEW."method" IS DISTINCT FROM OLD."method"
     OR NEW."methodDetail" IS DISTINCT FROM OLD."methodDetail"
     OR NEW."reference" IS DISTINCT FROM OLD."reference"
     OR NEW."referenceKey" IS DISTINCT FROM OLD."referenceKey"
     OR NEW."paidAt" IS DISTINCT FROM OLD."paidAt"
     OR NEW."amountMinor" IS DISTINCT FROM OLD."amountMinor"
     OR NEW."currency" IS DISTINCT FROM OLD."currency"
     OR NEW."fundingSource" IS DISTINCT FROM OLD."fundingSource"
     OR NEW."beneficiaryName" IS DISTINCT FROM OLD."beneficiaryName"
     OR NEW."beneficiaryAccount" IS DISTINCT FROM OLD."beneficiaryAccount"
     OR NEW."reason" IS DISTINCT FROM OLD."reason"
     OR NEW."receiptId" IS DISTINCT FROM OLD."receiptId"
     OR NEW."recordedById" IS DISTINCT FROM OLD."recordedById"
     OR NEW."recordedAt" IS DISTINCT FROM OLD."recordedAt" THEN
    RAISE EXCEPTION 'ExternalPayoutRecord is immutable';
  END IF;
  IF OLD."reimbursedAt" IS NOT NULL
     AND (NEW."reimbursedAt" IS DISTINCT FROM OLD."reimbursedAt"
       OR NEW."reimbursementReference" IS DISTINCT FROM OLD."reimbursementReference"
       OR NEW."reimbursedById" IS DISTINCT FROM OLD."reimbursedById") THEN
    RAISE EXCEPTION 'ExternalPayoutRecord reimbursement is already recorded';
  END IF;
  IF NEW."reimbursedAt" IS NOT NULL AND OLD."fundingSource" <> 'OWNER_FUNDED' THEN
    RAISE EXCEPTION 'Only an owner-funded advance is reimbursed';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ExternalPayoutRecord_immutable"
  BEFORE UPDATE ON "ExternalPayoutRecord"
  FOR EACH ROW EXECUTE FUNCTION "external_payout_record_immutable"();

CREATE OR REPLACE FUNCTION "external_payout_receipt_immutable"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ExternalPayoutReceipt is immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ExternalPayoutReceipt_immutable"
  BEFORE UPDATE ON "ExternalPayoutReceipt"
  FOR EACH ROW EXECUTE FUNCTION "external_payout_receipt_immutable"();
