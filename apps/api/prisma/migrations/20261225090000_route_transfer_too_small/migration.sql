-- Additive only: a final RouteTransfer status for a share below Razorpay's minimum transfer.
-- No existing row changes.
ALTER TYPE "RouteTransferStatus" ADD VALUE 'TOO_SMALL';
