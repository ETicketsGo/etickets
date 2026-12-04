-- Late capture recovery (2026-11-25 incident: a UPI payment captured 3.5 minutes after its
-- booking hold lapsed; no tickets, no refund, and the finance item was resolved by a click).
-- Additive only: one enum value, two nullable columns, two new enums, one new table.
-- The previous release never reads the new table or columns.

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'LATE_PAYMENT_UPDATE';

-- AlterTable
ALTER TABLE "ReconciliationDiscrepancy" ADD COLUMN "workflowState" TEXT;
ALTER TABLE "ReconciliationDiscrepancy" ADD COLUMN "evidence" JSONB;

-- CreateEnum
CREATE TYPE "LateCaptureKind" AS ENUM ('UNPAYABLE_BOOKING', 'DUPLICATE_CAPTURE');

-- CreateEnum
CREATE TYPE "LateCaptureState" AS ENUM ('DETECTED', 'AWAITING_DECISION', 'RESTORED', 'REFUND_SENDING', 'REFUND_PENDING', 'REFUND_PROCESSED', 'REFUND_FAILED', 'MANUAL_REVIEW');

-- CreateTable
CREATE TABLE "LateCapture" (
    "id" TEXT NOT NULL,
    "env" "PaymentEnv" NOT NULL,
    "kind" "LateCaptureKind" NOT NULL,
    "provider" TEXT NOT NULL,
    "providerPaymentId" TEXT NOT NULL,
    "providerOrderId" TEXT,
    "bookingId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "state" "LateCaptureState" NOT NULL DEFAULT 'DETECTED',
    "discrepancyId" TEXT,
    "stateReason" TEXT,
    "decidedBy" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "refundKey" TEXT,
    "refundGeneration" INTEGER NOT NULL DEFAULT 0,
    "refundCallStartedAt" TIMESTAMP(3),
    "providerRefundId" TEXT,
    "providerRefundStatus" TEXT,
    "refundedMinor" INTEGER NOT NULL DEFAULT 0,
    "refundInitiatedAt" TIMESTAMP(3),
    "refundProcessedAt" TIMESTAMP(3),
    "restoredAt" TIMESTAMP(3),
    "notifiedStages" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "alertedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LateCapture_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LateCapture_refundKey_key" ON "LateCapture"("refundKey");

-- CreateIndex
CREATE UNIQUE INDEX "LateCapture_provider_providerPaymentId_key" ON "LateCapture"("provider", "providerPaymentId");

-- CreateIndex
CREATE INDEX "LateCapture_state_nextAttemptAt_idx" ON "LateCapture"("state", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "LateCapture_bookingId_idx" ON "LateCapture"("bookingId");

-- CreateIndex
CREATE INDEX "LateCapture_discrepancyId_idx" ON "LateCapture"("discrepancyId");
