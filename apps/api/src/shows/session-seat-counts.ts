import { Prisma } from '@prisma/client';
import type { RawQueryClient } from '../inventory/seated-availability';
import { IN_PART_SOLD_UNIT } from '../inventory/whole-rows';

/**
 * One honest set of seat numbers for a reserved-seating date, counted from its ShowSeat rows.
 *
 * - physical  seats in the room (aisles and gaps are not seats)
 * - sellable  physical minus every seat blocked for any reason (closed, hidden, house,
 *             maintenance, manual): AVAILABLE + HELD + SOLD
 * - sold      SOLD, even when the seat sits in a block that was later closed or hidden
 * - held      HELD in a checkout that has not expired
 * - available can be bought right now: AVAILABLE, plus HELD whose checkout has expired
 * - partSoldUnits free seats of a box, table or booth that already has a sold seat. Such a box
 *             is not on sale (see whole-rows.ts), so these are neither sellable nor available.
 *
 * The ticket counters cannot say this: nothing that takes a seat off sale without selling it
 * moves them, so a stadium with 1,296 closed seats still advertised every one of them.
 */
export interface SessionSeatCounts {
  physical: number;
  sellable: number;
  sold: number;
  held: number;
  available: number;
  partSoldUnits: number;
}

export interface SeatStatusGroup {
  status: string;
  liveHold: boolean;
  /** In a sold-whole row that has a sold seat. */
  partSold?: boolean;
  n: number;
}

export const emptySessionSeatCounts = (): SessionSeatCounts => ({
  physical: 0,
  sellable: 0,
  sold: 0,
  held: 0,
  available: 0,
  partSoldUnits: 0,
});

/** Add one grouped count to a date's tally. Exported for the unit test of the rules. */
export function addSeatGroup(c: SessionSeatCounts, g: SeatStatusGroup): void {
  c.physical += g.n;
  if (g.status === 'BLOCKED') return;
  const free = g.status === 'AVAILABLE' || (g.status === 'HELD' && !g.liveHold);
  if (free && g.partSold) {
    c.partSoldUnits += g.n;
    return;
  }
  c.sellable += g.n;
  if (g.status === 'SOLD') c.sold += g.n;
  else if (g.status === 'HELD' && g.liveHold) c.held += g.n;
  else c.available += g.n; // AVAILABLE, or a lapsed hold waiting for the sweeper
}

/** Seat counts for many dates in ONE grouped query. Dates with no seats are absent. */
export async function seatCountsBySession(
  client: RawQueryClient,
  sessionIds: string[],
  now: Date = new Date(),
): Promise<Map<string, SessionSeatCounts>> {
  const out = new Map<string, SessionSeatCounts>();
  if (sessionIds.length === 0) return out;
  const rows = await client.$queryRaw<
    { sessionId: string; status: string; liveHold: boolean; partSold: boolean; n: number }[]
  >(Prisma.sql`
    SELECT ss."eventSessionId" AS "sessionId",
           ss."status"         AS "status",
           (ss."status" = 'HELD' AND ss."holdExpiresAt" > ${now}) AS "liveHold",
           (ss."status" <> 'SOLD' AND ${IN_PART_SOLD_UNIT}) AS "partSold",
           COUNT(*)::int       AS "n"
      FROM "ShowSeat" ss
      JOIN "Seat" s ON s."id" = ss."seatId"
     WHERE ss."eventSessionId" IN (${Prisma.join(sessionIds)})
       AND s."kind" <> 'GAP'
     GROUP BY 1, 2, 3, 4
  `);
  for (const r of rows) {
    const c = out.get(r.sessionId) ?? emptySessionSeatCounts();
    out.set(r.sessionId, c);
    addSeatGroup(c, {
      status: r.status,
      liveHold: !!r.liveHold,
      partSold: !!r.partSold,
      n: Number(r.n),
    });
  }
  return out;
}

/**
 * Capacity and sales per event, counted the way the event's own page counts them.
 *
 * A reserved-seating date (one with a room) is counted from its seats: capacity is its
 * sellable seats and sold is its sold seats, exactly as `seatCountsBySession`. Any other date
 * is counted from its ticket stock. Adding up the ticket stock of a reserved date instead was
 * wrong twice over: several ticket types over one room count its seats more than once, and a
 * closed or hidden corner still counted as capacity.
 *
 * `scope` is a condition on the event, aliased `e` (its organization, its venue). The event
 * list, the dashboard and the venue report all read this, so they agree with the event page.
 */
export interface EventCapacity {
  seatCapacity: number;
  seatSold: number;
  stockCapacity: number;
  stockSold: number;
}

export async function capacityByEvent(
  client: RawQueryClient,
  scope: Prisma.Sql,
  now: Date = new Date(),
): Promise<Map<string, EventCapacity>> {
  const rows = await client.$queryRaw<
    {
      eventId: string;
      seatCapacity: number;
      seatSold: number;
      stockCapacity: number;
      stockSold: number;
    }[]
  >(Prisma.sql`
    WITH scoped AS (
      SELECT es."id" FROM "EventSession" es JOIN "Event" e ON e."id" = es."eventId"
       WHERE ${scope} AND es."screenId" IS NOT NULL
    ),
    /* Rows of boxes, tables and booths with a sold seat: found once, then joined. */
    part_sold AS (
      SELECT DISTINCT ss."eventSessionId" AS "sessionId", s."rowId" AS "rowId"
        FROM "ShowSeat" ss
        JOIN "Seat" s          ON s."id" = ss."seatId"
        JOIN "SeatRow" r       ON r."id" = s."rowId"
        JOIN "SeatSection" sec ON sec."id" = r."sectionId" AND sec."soldWhole"
       WHERE ss."eventSessionId" IN (SELECT "id" FROM scoped)
         AND ss."status" = 'SOLD'
    ),
    seats AS (
      SELECT es."eventId" AS "eventId",
             COUNT(*) FILTER (
               WHERE ss."status" <> 'BLOCKED'
                 AND NOT (
                   (ss."status" = 'AVAILABLE'
                    OR (ss."status" = 'HELD' AND ss."holdExpiresAt" <= ${now}))
                   AND ps."rowId" IS NOT NULL
                 )
             )::int AS "seatCapacity",
             COUNT(*) FILTER (WHERE ss."status" = 'SOLD')::int AS "seatSold"
        FROM "ShowSeat" ss
        JOIN "Seat" s          ON s."id" = ss."seatId"
        JOIN "EventSession" es ON es."id" = ss."eventSessionId"
        LEFT JOIN part_sold ps ON ps."sessionId" = ss."eventSessionId" AND ps."rowId" = s."rowId"
       WHERE ss."eventSessionId" IN (SELECT "id" FROM scoped)
         AND s."kind" <> 'GAP'
       GROUP BY 1
    ),
    stock AS (
      SELECT es."eventId" AS "eventId",
             COALESCE(SUM(i."quantityTotal"), 0)::int AS "stockCapacity",
             COALESCE(SUM(i."quantitySold"), 0)::int  AS "stockSold"
        FROM "TicketInventory" i
        JOIN "TicketType" t    ON t."id" = i."ticketTypeId"
        JOIN "EventSession" es ON es."id" = t."eventSessionId"
        JOIN "Event" e         ON e."id" = es."eventId"
       WHERE ${scope}
         AND es."screenId" IS NULL
       GROUP BY 1
    )
    SELECT COALESCE(seats."eventId", stock."eventId") AS "eventId",
           COALESCE(seats."seatCapacity", 0)  AS "seatCapacity",
           COALESCE(seats."seatSold", 0)      AS "seatSold",
           COALESCE(stock."stockCapacity", 0) AS "stockCapacity",
           COALESCE(stock."stockSold", 0)     AS "stockSold"
      FROM seats
      FULL JOIN stock ON stock."eventId" = seats."eventId"
  `);
  return new Map(
    rows.map((r) => [
      r.eventId,
      {
        seatCapacity: Number(r.seatCapacity),
        seatSold: Number(r.seatSold),
        stockCapacity: Number(r.stockCapacity),
        stockSold: Number(r.stockSold),
      },
    ]),
  );
}

/** All of an event's capacity, or several events' added up. */
export function sumCapacity(list: Iterable<EventCapacity>): { capacity: number; sold: number } {
  let capacity = 0;
  let sold = 0;
  for (const c of list) {
    capacity += c.seatCapacity + c.stockCapacity;
    sold += c.seatSold + c.stockSold;
  }
  return { capacity, sold };
}
