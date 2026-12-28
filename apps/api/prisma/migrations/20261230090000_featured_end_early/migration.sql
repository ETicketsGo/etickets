-- Additive: who ended a featured spot early, and when.
ALTER TABLE "FeaturedEventRequest" ADD COLUMN "endedAt" TIMESTAMP(3);
ALTER TABLE "FeaturedEventRequest" ADD COLUMN "endedByUserId" TEXT;
