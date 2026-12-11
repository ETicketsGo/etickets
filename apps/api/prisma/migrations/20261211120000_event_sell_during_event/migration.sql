-- Opt-in: keep selling tickets while a session is running. Both columns have defaults, so
-- every existing event keeps closing sales at the session start. Additive only, no data change.
ALTER TABLE "Event" ADD COLUMN IF NOT EXISTS "sellDuringEvent" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Event" ADD COLUMN IF NOT EXISTS "sellDuringEventStopMinutes" INTEGER NOT NULL DEFAULT 0;
