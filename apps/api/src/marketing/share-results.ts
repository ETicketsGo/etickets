import { Prisma } from '@prisma/client';
import { TRACKED_SOURCES, type ShareSource } from '@eticketsgo/shared-types';

/** Bookings that count as sales here: the same two states campaign analytics uses. */
export const PAID_STATUSES = Prisma.sql`('CONFIRMED', 'PARTIALLY_REFUNDED')`;

export interface ShareResultRow {
  eventId: string;
  eventTitle: string;
  /** A listed channel, or null for bookings that did not arrive by a tracked link. */
  source: ShareSource | null;
  currency: string;
  bookings: number;
  tickets: number;
  /** Ticket value: subtotal less discount, minor units. Fees and tax are not revenue here. */
  ticketRevenueMinor: number;
}

/** The raw rows the aggregate query returns (bigints and sums arrive as numbers or strings). */
export interface RawShareRow {
  eventId: string;
  eventTitle: string;
  source: string | null;
  currency: string;
  bookings: number | string | bigint;
  tickets: number | string | bigint;
  revenue: number | string | bigint;
}

/**
 * Aggregates of CONFIRMED sales by event, channel and currency. Aggregates only: no buyer, no
 * booking id. Money is never added across currencies (one row per currency).
 */
export function shareResultsQuery(organizationId: string, eventId?: string) {
  return Prisma.sql`
    SELECT b."eventId" AS "eventId", e.title AS "eventTitle", b.source AS source, b.currency AS currency,
           count(*)::int AS bookings,
           COALESCE(sum(t.tickets), 0)::int AS tickets,
           COALESCE(sum(b."subtotalMinor" - b."discountMinor"), 0)::bigint AS revenue
    FROM "Booking" b
    JOIN "Event" e ON e.id = b."eventId"
    LEFT JOIN LATERAL (
      SELECT COALESCE(sum(bi.quantity), 0) AS tickets
      FROM "BookingItem" bi WHERE bi."bookingId" = b.id AND bi.kind = 'TICKET'
    ) t ON true
    WHERE b."organizationId" = ${organizationId}
      AND b.status IN ${PAID_STATUSES}
      AND b."confirmedAt" IS NOT NULL
      ${eventId ? Prisma.sql`AND b."eventId" = ${eventId}` : Prisma.empty}
    GROUP BY b."eventId", e.title, b.source, b.currency
    ORDER BY e.title, b.currency, revenue DESC`;
}

/** Normalises the raw rows: unlisted sources collapse to null (untracked), numbers are numbers. */
export function shapeShareRows(rows: RawShareRow[]): ShareResultRow[] {
  const merged = new Map<string, ShareResultRow>();
  for (const r of rows) {
    const source = (TRACKED_SOURCES as readonly string[]).includes(r.source ?? '')
      ? (r.source as ShareSource)
      : null;
    const key = `${r.eventId}|${source ?? ''}|${r.currency}`;
    const prev = merged.get(key);
    const add = {
      bookings: Number(r.bookings),
      tickets: Number(r.tickets),
      ticketRevenueMinor: Number(r.revenue),
    };
    if (prev) {
      prev.bookings += add.bookings;
      prev.tickets += add.tickets;
      prev.ticketRevenueMinor += add.ticketRevenueMinor;
    } else {
      merged.set(key, {
        eventId: r.eventId,
        eventTitle: r.eventTitle,
        source,
        currency: r.currency,
        ...add,
      });
    }
  }
  return [...merged.values()];
}
