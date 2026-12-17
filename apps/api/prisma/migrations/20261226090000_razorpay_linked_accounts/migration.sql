-- Razorpay linked accounts created through the API, default-on automatic payouts, and carried
-- below-minimum amounts paid once. Additive only: nullable or defaulted columns, one index.

-- AlterTable
ALTER TABLE "OrganizerPaymentAccount" ADD COLUMN     "automaticPayoutsOffAt" TIMESTAMP(3),
ADD COLUMN     "automaticPayoutsOffById" TEXT,
ADD COLUMN     "transfersActive" BOOLEAN,
ADD COLUMN     "accountSource" TEXT,
ADD COLUMN     "routeStakeholderId" TEXT,
ADD COLUMN     "routeProductId" TEXT,
ADD COLUMN     "routeActivationStatus" TEXT,
ADD COLUMN     "routeRequirements" JSONB,
ADD COLUMN     "routeStatusAt" TIMESTAMP(3),
ADD COLUMN     "businessCategory" TEXT,
ADD COLUMN     "businessSubcategory" TEXT,
ADD COLUMN     "routeBankAccountId" TEXT,
ADD COLUMN     "routeBankVersion" INTEGER,
ADD COLUMN     "routeLastError" TEXT,
ADD COLUMN     "routeSubmittingAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Settlement" ADD COLUMN     "carryPaidByAttemptId" TEXT,
ADD COLUMN     "carryPaidAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "SettlementTransferAttempt" ADD COLUMN     "includedCarryMinor" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "Settlement_organizationId_provider_currency_owedBelowMinimumMinor_idx" ON "Settlement"("organizationId", "provider", "currency", "owedBelowMinimumMinor");
