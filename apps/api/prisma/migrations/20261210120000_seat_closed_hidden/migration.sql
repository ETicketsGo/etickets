-- Event seating availability: an organizer closes or hides sections, rows or seats for one
-- event (corners of a four-sided room, seats behind the stage) without changing the layout.
-- Additive only: two new values on the per-show override kind.
ALTER TYPE "SeatOverrideKind" ADD VALUE IF NOT EXISTS 'CLOSED';
ALTER TYPE "SeatOverrideKind" ADD VALUE IF NOT EXISTS 'HIDDEN';
