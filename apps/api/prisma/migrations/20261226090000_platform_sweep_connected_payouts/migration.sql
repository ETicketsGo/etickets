-- Additive only: two new tables and one enum. Nothing existing is altered.

-- CreateEnum
CREATE TYPE "PlatformPayoutStatus" AS ENUM ('REQUESTED', 'PENDING', 'IN_TRANSIT', 'PAID', 'FAILED', 'CANCELED', 'UNKNOWN');

-- CreateTable
CREATE TABLE "PlatformPayout" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'stripe',
    "currency" TEXT NOT NULL,
    "sweepDate" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "availableMinor" INTEGER NOT NULL,
    "organizerLiabilityMinor" INTEGER NOT NULL,
    "refundLiabilityMinor" INTEGER NOT NULL,
    "reserveMinor" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "providerPayoutId" TEXT,
    "status" "PlatformPayoutStatus" NOT NULL DEFAULT 'REQUESTED',
    "failureCode" TEXT,
    "failureMessage" TEXT,
    "arrivalDate" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformPayout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConnectedAccountPayout" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'stripe',
    "connectedAccountId" TEXT NOT NULL,
    "organizationId" TEXT,
    "providerPayoutId" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "automatic" BOOLEAN NOT NULL DEFAULT true,
    "arrivalDate" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "failureCode" TEXT,
    "failureMessage" TEXT,
    "transferIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "itemsReadAt" TIMESTAMP(3),
    "providerCreatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConnectedAccountPayout_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PlatformPayout_idempotencyKey_key" ON "PlatformPayout"("idempotencyKey");
CREATE UNIQUE INDEX "PlatformPayout_providerPayoutId_key" ON "PlatformPayout"("providerPayoutId");
CREATE INDEX "PlatformPayout_status_idx" ON "PlatformPayout"("status");
CREATE UNIQUE INDEX "PlatformPayout_provider_currency_sweepDate_key" ON "PlatformPayout"("provider", "currency", "sweepDate");
CREATE UNIQUE INDEX "ConnectedAccountPayout_providerPayoutId_key" ON "ConnectedAccountPayout"("providerPayoutId");
CREATE INDEX "ConnectedAccountPayout_connectedAccountId_providerCreatedAt_idx" ON "ConnectedAccountPayout"("connectedAccountId", "providerCreatedAt");
CREATE INDEX "ConnectedAccountPayout_organizationId_idx" ON "ConnectedAccountPayout"("organizationId");
