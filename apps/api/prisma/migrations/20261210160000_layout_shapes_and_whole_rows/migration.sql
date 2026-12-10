-- Seating phase 2: landmarks on the plan, curved and staggered rows, tables/boxes/booths,
-- and rows sold whole. Every column is additive with a constant default (no table rewrite
-- on PG 11+), and old code ignores them, so this is safe to roll back past.
ALTER TABLE "SeatMap" ADD COLUMN IF NOT EXISTS "landmarks" JSONB;
ALTER TABLE "SeatSection" ADD COLUMN IF NOT EXISTS "curveDeg" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "SeatSection" ADD COLUMN IF NOT EXISTS "arrangement" TEXT NOT NULL DEFAULT 'ROWS';
ALTER TABLE "SeatSection" ADD COLUMN IF NOT EXISTS "soldWhole" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SeatRow" ADD COLUMN IF NOT EXISTS "offsetHalf" INTEGER NOT NULL DEFAULT 0;
