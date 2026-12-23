-- Event-level control of "Filling fast" / "Only N left". Additive: one enum, three defaulted
-- columns. Existing events keep today's behaviour (a count when few are left).
CREATE TYPE "EventAvailabilityDisplay" AS ENUM ('NONE', 'FILLING_FAST', 'COUNT', 'BOTH');

ALTER TABLE "Event" ADD COLUMN "availabilityDisplay" "EventAvailabilityDisplay" NOT NULL DEFAULT 'COUNT',
ADD COLUMN "fewLeftThreshold" INTEGER NOT NULL DEFAULT 10,
ADD COLUMN "fillingFastPercent" INTEGER NOT NULL DEFAULT 70;
