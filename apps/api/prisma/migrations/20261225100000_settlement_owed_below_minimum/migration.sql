-- Additive only: what a Route settlement still owes below Razorpay's minimum transfer.
-- Defaults to 0; no existing row changes meaning.
ALTER TABLE "Settlement" ADD COLUMN "owedBelowMinimumMinor" INTEGER NOT NULL DEFAULT 0;
