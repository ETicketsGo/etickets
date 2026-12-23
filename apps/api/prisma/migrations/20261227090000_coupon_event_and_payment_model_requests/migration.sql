-- Coupon.eventId (a discount code limited to one event) and PaymentModelRequest (an organizer's
-- request for a different payment model, plus the Super Admin decision). Additive only: one
-- nullable column, a new table, new enums and indexes. Existing coupons stay organization-wide
-- (eventId NULL). No money code reads PaymentModelRequest.

-- CreateEnum
CREATE TYPE "PaymentModelRequestKind" AS ENUM ('EARLIER_PAYOUTS', 'DIRECT_COLLECTION');

-- CreateEnum
CREATE TYPE "PaymentModelRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN');

-- AlterTable
ALTER TABLE "Coupon" ADD COLUMN     "eventId" TEXT;

-- CreateTable
CREATE TABLE "PaymentModelRequest" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" "PaymentModelRequestKind" NOT NULL,
    "status" "PaymentModelRequestStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT NOT NULL,
    "eligibility" JSONB,
    "openKey" TEXT,
    "requestedById" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" TEXT,
    "withdrawnById" TEXT,
    "withdrawnAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentModelRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PaymentModelRequest_openKey_key" ON "PaymentModelRequest"("openKey");

-- CreateIndex
CREATE INDEX "PaymentModelRequest_organizationId_createdAt_idx" ON "PaymentModelRequest"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "PaymentModelRequest_status_createdAt_idx" ON "PaymentModelRequest"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Coupon_eventId_idx" ON "Coupon"("eventId");

-- AddForeignKey
ALTER TABLE "Coupon" ADD CONSTRAINT "Coupon_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentModelRequest" ADD CONSTRAINT "PaymentModelRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

