-- CreateEnum
CREATE TYPE "CancellationCostStatus" AS ENUM ('PENDING', 'CHARGED', 'WAIVED');

-- AlterTable
ALTER TABLE "Refund" ADD COLUMN     "cancelledByOrganizer" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "organizerFeeReturnedMinor" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "CancellationProcessingCost" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "refundId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "status" "CancellationCostStatus" NOT NULL,
    "amountMinor" INTEGER,
    "providerTaxMinor" INTEGER,
    "source" TEXT,
    "note" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastAttemptAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "pendingAlertedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "resolvedByUserId" TEXT,
    "resolutionReason" TEXT,
    "evidenceRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CancellationProcessingCost_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CancellationProcessingCost_paymentId_key" ON "CancellationProcessingCost"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "CancellationProcessingCost_bookingId_key" ON "CancellationProcessingCost"("bookingId");

-- CreateIndex
CREATE UNIQUE INDEX "CancellationProcessingCost_refundId_key" ON "CancellationProcessingCost"("refundId");

-- CreateIndex
CREATE INDEX "CancellationProcessingCost_organizationId_status_idx" ON "CancellationProcessingCost"("organizationId", "status");

-- CreateIndex
CREATE INDEX "CancellationProcessingCost_status_nextAttemptAt_idx" ON "CancellationProcessingCost"("status", "nextAttemptAt");

-- AddForeignKey
ALTER TABLE "CancellationProcessingCost" ADD CONSTRAINT "CancellationProcessingCost_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CancellationProcessingCost" ADD CONSTRAINT "CancellationProcessingCost_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CancellationProcessingCost" ADD CONSTRAINT "CancellationProcessingCost_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CancellationProcessingCost" ADD CONSTRAINT "CancellationProcessingCost_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

