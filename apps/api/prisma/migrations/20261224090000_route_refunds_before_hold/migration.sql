-- Additive: Route refunds that arrive before a held transfer exists (NOT_HELD rows, unappliedRefundMinor).
-- AlterEnum
ALTER TYPE "RouteTransferStatus" ADD VALUE 'NOT_HELD';

-- AlterTable
ALTER TABLE "RouteTransfer" ADD COLUMN     "unappliedRefundMinor" INTEGER NOT NULL DEFAULT 0;

