-- The event's own seating choice for a seat, applied whenever the seat is next freed.
-- Nullable with no default: a metadata-only change, no table rewrite.
ALTER TABLE "ShowSeat" ADD COLUMN IF NOT EXISTS "eventClosedKind" "SeatOverrideKind";
