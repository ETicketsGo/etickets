-- Provider settlement evidence: one row per payment the provider has paid out to the platform.
-- Additive only: one new table. Older releases never read it, so a rollback is unaffected.

-- CreateTable
CREATE TABLE "PaymentProviderSettlement" (
    "paymentId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "settlementRef" TEXT,
    "amountMinor" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentProviderSettlement_pkey" PRIMARY KEY ("paymentId")
);

-- AddForeignKey
ALTER TABLE "PaymentProviderSettlement" ADD CONSTRAINT "PaymentProviderSettlement_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
