-- Event-level payout holding period (an admin override, 0-30 days). Additive and nullable:
-- every existing event keeps inheriting the organizer's / platform's hold.
ALTER TABLE "Event" ADD COLUMN "payoutHoldDays" INTEGER;
ALTER TABLE "Event" ADD COLUMN "payoutHoldReason" TEXT;
ALTER TABLE "Event" ADD COLUMN "payoutHoldSetById" TEXT;
ALTER TABLE "Event" ADD COLUMN "payoutHoldSetAt" TIMESTAMP(3);
ALTER TABLE "Event" ADD CONSTRAINT "Event_payoutHoldDays_range" CHECK ("payoutHoldDays" IS NULL OR ("payoutHoldDays" >= 0 AND "payoutHoldDays" <= 30));
