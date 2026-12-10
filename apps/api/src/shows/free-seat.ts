import { Prisma } from '@prisma/client';

/** The event's own choice is in force: the seat was closed or hidden for this event. */
export const EVENT_CLOSED = Prisma.sql`"eventClosedKind" IS NOT NULL`;

/**
 * For a block lifted by hand from the live seat map only (an expiry is not a decision, so the
 * expiry sweep keeps the event's choice with EVENT_CLOSED).
 *
 * The event's choice is in force unless the block being lifted IS that choice. Lifting a
 * CLOSED or HIDDEN block from the live seat map opens the seat on purpose; lifting a house
 * or manual block from a seat the event closed leaves it closed.
 */
export const EVENT_CLOSED_UNLESS_LIFTED = Prisma.sql`"eventClosedKind" IS NOT NULL
  AND COALESCE("overrideKind"::text, '') NOT IN ('CLOSED', 'HIDDEN')`;

/**
 * SQL SET list for freeing a seat. A seat the event closed or hid (`eventClosedKind`, when
 * `keep` holds) goes back to BLOCKED with that kind; any other seat goes back on sale. Every
 * path that frees a seat (a lapsed checkout, a refund, a lifted or expired block) uses this,
 * so an event's closed corners and hidden backstage cannot come back on sale by a side door.
 * Postgres evaluates every SET expression against the row as it was, so the CASEs all see
 * the old `eventClosedKind`.
 */
export function freeSeatSet(keep: Prisma.Sql = EVENT_CLOSED): Prisma.Sql {
  return Prisma.sql`
  "status" = CASE WHEN ${keep} THEN 'BLOCKED' ELSE 'AVAILABLE' END,
  "overrideKind" = CASE WHEN ${keep} THEN "eventClosedKind" ELSE NULL END,
  "overrideReason" = CASE
    WHEN ${keep} AND "eventClosedKind" = 'HIDDEN' THEN 'Hidden for this event.'
    WHEN ${keep} THEN 'Closed for this event.'
    ELSE NULL END,
  "overrideByUserId" = NULL,
  "overrideAt" = CASE WHEN ${keep} THEN NOW() ELSE NULL END,
  "overrideExpiresAt" = NULL,
  "eventClosedKind" = CASE WHEN ${keep} THEN "eventClosedKind" ELSE NULL END,
  "holdBookingId" = NULL,
  "holdExpiresAt" = NULL,
  "version" = "version" + 1,
  "updatedAt" = NOW()`;
}
