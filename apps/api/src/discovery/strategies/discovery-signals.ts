/**
 * What an event must have earned before a section may call it "trending" or "most popular".
 *
 * ── WHY ────────────────────────────────────────────────────────────────────────────
 * Both sections used to rank whatever was on sale and show the top eight, so an event with no
 * bookings at all was "trending" as long as there were fewer than eight events - in a new city,
 * always. Three Hyderabad events with no sales between them were "Trending", "Most popular" and
 * "Recommended for you" at once. A label that is true of everything says nothing.
 *
 * Confirmed bookings are the only engagement the platform records (there is no view tracking),
 * so they are the signal. Below these floors an event is simply not in the section, and a
 * section with nothing in it is dropped by the composer and never drawn.
 */
export interface EngagementFloor {
  /** At least this many confirmed bookings... */
  minBookings: number;
  /** ...made within this many days (trending), or ever (popular: null). */
  withinDays: number | null;
}

/** Selling now: bookings in the last two weeks. */
export const TRENDING_FLOOR: EngagementFloor = { minBookings: 3, withinDays: 14 };

/** Sold well overall. */
export const POPULAR_FLOOR: EngagementFloor = { minBookings: 5, withinDays: null };

/** The earliest booking that counts towards a floor, or undefined for "ever". */
export function floorSince(floor: EngagementFloor, now: Date): Date | undefined {
  return floor.withinDays === null
    ? undefined
    : new Date(now.getTime() - floor.withinDays * 24 * 60 * 60 * 1000);
}
