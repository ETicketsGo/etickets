-- Write-ahead record of every request to a payment provider to open an order/checkout.
-- Additive only: a new enum and a new table. No existing row or column changes.

-- CreateEnum
CREATE TYPE "ProviderOrderAttemptStatus" AS ENUM ('IN_FLIGHT', 'CREATED', 'REJECTED', 'UNCERTAIN', 'LOCATED');

-- CreateTable
CREATE TABLE "ProviderOrderAttempt" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "provider" TEXT,
    "attemptNo" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" "ProviderOrderAttemptStatus" NOT NULL DEFAULT 'IN_FLIGHT',
    "providerOrderId" TEXT,
    "requestExpiresAt" TIMESTAMP(3),
    "returnToApp" BOOLEAN NOT NULL DEFAULT false,
    "leaseUntil" TIMESTAMP(3) NOT NULL,
    "failureCode" TEXT,
    "checkCount" INTEGER NOT NULL DEFAULT 0,
    "lastCheckedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderOrderAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderOrderAttempt_idempotencyKey_key" ON "ProviderOrderAttempt"("idempotencyKey");

-- CreateIndex
CREATE INDEX "ProviderOrderAttempt_bookingId_idx" ON "ProviderOrderAttempt"("bookingId");

-- CreateIndex
CREATE INDEX "ProviderOrderAttempt_status_lastCheckedAt_idx" ON "ProviderOrderAttempt"("status", "lastCheckedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderOrderAttempt_paymentId_attemptNo_key" ON "ProviderOrderAttempt"("paymentId", "attemptNo");

-- AddForeignKey
ALTER TABLE "ProviderOrderAttempt" ADD CONSTRAINT "ProviderOrderAttempt_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
