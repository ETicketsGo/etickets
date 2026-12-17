-- Automated organizer payouts (additive only: new enums, nullable/defaulted columns, one new table).
-- Every existing Settlement becomes payoutMode MANUAL by the column default: nothing already owed
-- or paid is moved onto the automatic path.
-- CreateEnum
CREATE TYPE "SettlementPayoutMode" AS ENUM ('MANUAL', 'AUTOMATIC');

-- CreateEnum
CREATE TYPE "RouteTransferStatus" AS ENUM ('REQUESTED', 'HELD', 'RELEASED', 'SETTLED', 'FAILED', 'UNKNOWN');

-- AlterTable
ALTER TABLE "OrganizerPaymentAccount" ADD COLUMN     "automaticPayoutsAt" TIMESTAMP(3),
ADD COLUMN     "automaticPayoutsById" TEXT;

-- AlterTable
ALTER TABLE "Settlement" ADD COLUMN     "autoAlertedAt" TIMESTAMP(3),
ADD COLUMN     "autoAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "nextAutoAttemptAt" TIMESTAMP(3),
ADD COLUMN     "payoutMode" "SettlementPayoutMode" NOT NULL DEFAULT 'MANUAL',
ADD COLUMN     "transferConfirmedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "RouteTransfer" (
    "id" TEXT NOT NULL,
    "settlementId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "providerPaymentRef" TEXT NOT NULL,
    "linkedAccountId" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "status" "RouteTransferStatus" NOT NULL DEFAULT 'REQUESTED',
    "providerTransferId" TEXT,
    "reversedMinor" INTEGER NOT NULL DEFAULT 0,
    "providerStatusRaw" TEXT,
    "settlementStatusRaw" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMP(3),
    "settledAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RouteTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RouteTransfer_paymentId_key" ON "RouteTransfer"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "RouteTransfer_providerTransferId_key" ON "RouteTransfer"("providerTransferId");

-- CreateIndex
CREATE INDEX "RouteTransfer_settlementId_status_idx" ON "RouteTransfer"("settlementId", "status");

-- CreateIndex
CREATE INDEX "Settlement_payoutMode_status_idx" ON "Settlement"("payoutMode", "status");

-- AddForeignKey
ALTER TABLE "RouteTransfer" ADD CONSTRAINT "RouteTransfer_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "Settlement"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RouteTransfer" ADD CONSTRAINT "RouteTransfer_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

