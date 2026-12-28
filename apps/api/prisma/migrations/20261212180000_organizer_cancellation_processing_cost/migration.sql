-- Cancellation processing cost (owner rules 2026-12-13). Additive only: new enums, new nullable
-- columns, one new table. No existing row is rewritten, so no past cancellation is charged.

-- CreateEnum
CREATE TYPE "CancellationCostStatus" AS ENUM ('PENDING', 'UNDECIDED', 'CHARGED', 'ABSORBED');

-- CreateEnum
CREATE TYPE "CancellationResponsibility" AS ENUM ('ORGANIZER_CANCELLED', 'ADMIN_ORGANIZER_FAULT', 'ADMIN_PLATFORM_FAULT', 'ADMIN_OTHER');

-- CreateEnum
CREATE TYPE "CancellationCostBearer" AS ENUM ('ORGANIZER', 'PLATFORM');

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "cancellationCostBearer" "CancellationCostBearer",
ADD COLUMN     "cancellationReason" TEXT,
ADD COLUMN     "cancellationResponsibility" "CancellationResponsibility",
ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "cancelledByUserId" TEXT;

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'EVENT_CANCELLED_BY_ADMIN';

-- AlterTable
ALTER TABLE "EventSession" ADD COLUMN     "cancellationCostBearer" "CancellationCostBearer",
ADD COLUMN     "cancellationReason" TEXT,
ADD COLUMN     "cancellationResponsibility" "CancellationResponsibility",
ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "cancelledByUserId" TEXT,
ADD COLUMN     "tookPlaceConfirmedAt" TIMESTAMP(3),
ADD COLUMN     "tookPlaceConfirmedByUserId" TEXT,
ADD COLUMN     "tookPlaceReason" TEXT;

-- AlterTable
ALTER TABLE "Refund" ADD COLUMN     "organizerFeeReturnedMinor" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "sessionCancelled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "CancellationProcessingCost" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "refundId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "status" "CancellationCostStatus" NOT NULL,
    "costBearer" "CancellationCostBearer",
    "responsibility" "CancellationResponsibility",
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
    "decidedByUserId" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" TEXT,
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


-- The bearer and the status cannot disagree, whatever code writes the row: UNDECIDED has no
-- bearer; PENDING has a bearer and no figure yet; CHARGED is the organizer with a figure;
-- ABSORBED is ETicketsGo (figure when known).
ALTER TABLE "CancellationProcessingCost" ADD CONSTRAINT "CancellationProcessingCost_bearer_status_check" CHECK (
  ("status" = 'UNDECIDED' AND "costBearer" IS NULL)
  OR ("status" = 'PENDING' AND "costBearer" IS NOT NULL AND "amountMinor" IS NULL)
  OR ("status" = 'CHARGED' AND "costBearer" = 'ORGANIZER' AND "amountMinor" IS NOT NULL)
  OR ("status" = 'ABSORBED' AND "costBearer" = 'PLATFORM')
);
ALTER TABLE "CancellationProcessingCost" ADD CONSTRAINT "CancellationProcessingCost_amount_check" CHECK ("amountMinor" IS NULL OR "amountMinor" >= 0);

-- A cancellation's responsibility fixes its bearer, except ADMIN_OTHER where the admin chose one.
ALTER TABLE "EventSession" ADD CONSTRAINT "EventSession_cancellation_bearer_check" CHECK (
  ("cancellationResponsibility" IS NULL AND "cancellationCostBearer" IS NULL)
  OR ("cancellationResponsibility" IN ('ORGANIZER_CANCELLED', 'ADMIN_ORGANIZER_FAULT') AND "cancellationCostBearer" = 'ORGANIZER')
  OR ("cancellationResponsibility" = 'ADMIN_PLATFORM_FAULT' AND "cancellationCostBearer" = 'PLATFORM')
  OR ("cancellationResponsibility" = 'ADMIN_OTHER' AND "cancellationCostBearer" IS NOT NULL)
);
ALTER TABLE "Event" ADD CONSTRAINT "Event_cancellation_bearer_check" CHECK (
  ("cancellationResponsibility" IS NULL AND "cancellationCostBearer" IS NULL)
  OR ("cancellationResponsibility" IN ('ORGANIZER_CANCELLED', 'ADMIN_ORGANIZER_FAULT') AND "cancellationCostBearer" = 'ORGANIZER')
  OR ("cancellationResponsibility" = 'ADMIN_PLATFORM_FAULT' AND "cancellationCostBearer" = 'PLATFORM')
  OR ("cancellationResponsibility" = 'ADMIN_OTHER' AND "cancellationCostBearer" IS NOT NULL)
);
