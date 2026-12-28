import { Prisma } from '@prisma/client';
import { IN_PART_SOLD_UNIT } from './whole-rows';

/** Anything that can run a raw query: the root client or a transaction. */
export interface RawQueryClient {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

/**
 * Seats a buyer can take right now, per reserved-seating ticket type, counted from the seats.
 *
 * -- THE BUG THIS FIXES -------------------------------------------------------------------
 * Reserved seating reported "available" as the ticket type's counters: total minus sold minus
 * held. Nothing that takes a seat off sale WITHOUT selling it - a house seat, a broken seat,
 * a corner the organizer closed for a concert - moves those counters, so every one of them
 * was still advertised. A layout with 68 sellable seats and 2 house seats offered 70.
 *
 * The seats are the truth: a seat can be bought exactly when its ShowSeat is AVAILABLE (the
 * hold is `UPDATE ... WHERE status = 'AVAILABLE'`). So this counts those, and nothing else
 * has to remember to adjust a number. The free seats of a box that already has a sold seat
 * are not counted either: that box is not on sale (whole-rows.ts).
 *
 * Only ticket types that sell seats are in the result (a category, no standing zone); the
 * caller keeps its own answer for every other kind. A seated type with no free seat is 0.
 */
export async function availableSeatsByTicketType(
  client: RawQueryClient,
  ticketTypeIds: string[],
): Promise<Map<string, number>> {
  if (ticketTypeIds.length === 0) return new Map();
  const rows = await client.$queryRaw<{ ticketTypeId: string; available: number }[]>(Prisma.sql`
    SELECT tt."id" AS "ticketTypeId",
           COUNT(ss."id")::int AS "available"
      FROM "TicketType" tt
      LEFT JOIN "Seat" s
             ON s."seatCategoryId" = tt."seatCategoryId"
            AND s."kind" <> 'GAP'
      LEFT JOIN "ShowSeat" ss
             ON ss."seatId" = s."id"
            AND ss."eventSessionId" = tt."eventSessionId"
            AND ss."status" = 'AVAILABLE'
            AND NOT ${IN_PART_SOLD_UNIT}
     WHERE tt."id" IN (${Prisma.join(ticketTypeIds)})
       AND tt."seatCategoryId" IS NOT NULL
       AND tt."seatZoneId" IS NULL
     GROUP BY tt."id"
  `);
  return new Map(rows.map((r) => [r.ticketTypeId, Number(r.available)]));
}

/** Whether a client can run raw queries (test doubles of the counter reader cannot). */
export function canQueryRaw(client: unknown): client is RawQueryClient {
  return typeof (client as { $queryRaw?: unknown })?.$queryRaw === 'function';
}

/**
 * The sellable stock of each reserved-seating ticket type, for the "Filling fast" badge.
 *
 * `capacity` is every seat of the category that can be sold at all in this show: a seat the
 * organizer closed, made a house seat or hid is BLOCKED and not counted, so it can never
 * make a show look emptier than it is. `sold` is confirmed sales only; a held seat is not a
 * sale, so abandoned carts cannot push a show towards "filling fast".
 */
export async function seatedStockByTicketType(
  client: RawQueryClient,
  ticketTypeIds: string[],
): Promise<Map<string, { capacity: number; sold: number }>> {
  if (ticketTypeIds.length === 0) return new Map();
  const rows = await client.$queryRaw<{ ticketTypeId: string; capacity: number; sold: number }[]>(
    Prisma.sql`
    SELECT tt."id" AS "ticketTypeId",
           COUNT(ss."id") FILTER (WHERE ss."status" <> 'BLOCKED')::int AS "capacity",
           COUNT(ss."id") FILTER (WHERE ss."status" = 'SOLD')::int AS "sold"
      FROM "TicketType" tt
      LEFT JOIN "Seat" s
             ON s."seatCategoryId" = tt."seatCategoryId"
            AND s."kind" <> 'GAP'
      LEFT JOIN "ShowSeat" ss
             ON ss."seatId" = s."id"
            AND ss."eventSessionId" = tt."eventSessionId"
     WHERE tt."id" IN (${Prisma.join(ticketTypeIds)})
       AND tt."seatCategoryId" IS NOT NULL
       AND tt."seatZoneId" IS NULL
     GROUP BY tt."id"
  `,
  );
  return new Map(
    rows.map((r) => [r.ticketTypeId, { capacity: Number(r.capacity), sold: Number(r.sold) }]),
  );
}
