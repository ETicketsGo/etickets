import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppException, ErrorCodes } from '../common/errors';

/** Anything that can run a raw query (as in seated-availability.ts, which imports this file). */
interface RawQueryClient {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

/**
 * Boxes, tables and booths are sold whole.
 *
 * A block marked `soldWhole` sells each row as one unit. The unit is the row's seats that the
 * event has not taken off sale: a seat the event closed, or a house seat, is not part of it. A
 * seat in somebody's checkout IS part of it, so a box is never split between two buyers.
 *
 * A unit with a seat already SOLD is not on sale at all. That happens when one ticket of a box
 * booking is refunded, or when the seats were sold one by one before the block was made a box.
 * Selling the rest seat by seat would quietly turn a box into single seats, so the rest wait:
 * the existing booking is untouched, and the organizer decides (sell the block by the seat, or
 * cancel the remaining tickets of that booking so the box comes back whole).
 *
 * Checked inside the booking transaction, before the conditional hold, so it holds for every
 * caller - the seat map, the API, the box office. The hold itself is unchanged: one
 * `UPDATE ... WHERE status = 'AVAILABLE'` over all the seats, all or nothing.
 */

/**
 * True for a seat of a sold-whole row in which some seat is already SOLD: not for sale while
 * that is so. Expects the seat's `ShowSeat` as `ss` and its `Seat` as `s`. Every count a buyer
 * or an organizer reads uses this one rule, so no screen can offer what the hold refuses.
 */
export const IN_PART_SOLD_UNIT = Prisma.sql`EXISTS (
  SELECT 1
    FROM "SeatRow" ur
    JOIN "SeatSection" us ON us."id" = ur."sectionId" AND us."soldWhole"
    JOIN "Seat" us2       ON us2."rowId" = ur."id"
    JOIN "ShowSeat" uss   ON uss."seatId" = us2."id"
                         AND uss."eventSessionId" = ss."eventSessionId"
                         AND uss."status" = 'SOLD'
   WHERE ur."id" = s."rowId"
)`;

interface UnitSeat {
  seatId: string;
  rowId: string;
  row: string;
  section: string;
  arrangement: string;
  status: string;
}

async function unitSeatsTouched(
  client: RawQueryClient,
  eventSessionId: string,
  seatIds: string[],
): Promise<UnitSeat[]> {
  return client.$queryRaw<UnitSeat[]>(Prisma.sql`
    SELECT s."id"            AS "seatId",
           r."id"            AS "rowId",
           r."label"         AS "row",
           sec."name"        AS "section",
           sec."arrangement" AS "arrangement",
           ss."status"       AS "status"
      FROM "Seat" s
      JOIN "SeatRow" r       ON r."id" = s."rowId"
      JOIN "SeatSection" sec ON sec."id" = r."sectionId"
      JOIN "ShowSeat" ss     ON ss."seatId" = s."id" AND ss."eventSessionId" = ${eventSessionId}
     WHERE sec."soldWhole"
       AND s."kind" <> 'GAP'
       AND r."id" IN (SELECT s2."rowId" FROM "Seat" s2 WHERE s2."id" IN (${Prisma.join(seatIds)}))
  `);
}

function byRow(seats: UnitSeat[]): UnitSeat[][] {
  const rows = new Map<string, UnitSeat[]>();
  for (const seat of seats) rows.set(seat.rowId, [...(rows.get(seat.rowId) ?? []), seat]);
  return [...rows.values()];
}

const nounOf = (arrangement: string) =>
  arrangement === 'TABLES' ? 'table' : arrangement === 'BOOTHS' ? 'booth' : 'box';

export async function assertWholeRows(
  tx: RawQueryClient,
  eventSessionId: string,
  seatIds: string[],
): Promise<void> {
  if (seatIds.length === 0) return;
  const seats = await unitSeatsTouched(tx, eventSessionId, seatIds);
  if (seats.length === 0) return;
  const asked = new Set(seatIds);
  for (const row of byRow(seats)) {
    const { section, row: label, arrangement } = row[0];
    const noun = nounOf(arrangement);
    if (row.some((s) => s.status === 'SOLD')) {
      throw new AppException(
        ErrorCodes.BOOKING_INVENTORY_UNAVAILABLE,
        `${section} ${label} is a ${noun} sold as a whole and part of it is already sold, so it is not on sale.`,
        HttpStatus.CONFLICT,
        { eventSessionId, section, row: label },
      );
    }
    const unit = row.filter((s) => s.status !== 'BLOCKED');
    if (unit.every((s) => asked.has(s.seatId))) continue;
    throw new AppException(
      ErrorCodes.VALIDATION_FAILED,
      `${section} ${label} is a ${noun} sold as a whole. Choose all ${unit.length} of its seats.`,
      HttpStatus.BAD_REQUEST,
      { eventSessionId, section, row: label, seats: unit.length },
    );
  }
}

/**
 * The size of the one box, table or booth these seats make up, or null when they are anything
 * else (ordinary seats, two boxes, part of a box, a box with a sold seat). Read before the
 * booking transaction, only to size a pay-at-venue reservation; the hold still runs
 * `assertWholeRows` and the conditional update, so a stale answer here cannot sell anything.
 */
export async function singleWholeUnitSize(
  client: RawQueryClient,
  eventSessionId: string,
  seatIds: string[],
): Promise<number | null> {
  if (seatIds.length === 0) return null;
  const seats = await unitSeatsTouched(client, eventSessionId, seatIds);
  const rows = byRow(seats);
  if (rows.length !== 1) return null;
  const row = rows[0];
  if (row.some((s) => s.status === 'SOLD')) return null;
  const unit = row.filter((s) => s.status !== 'BLOCKED');
  const asked = new Set(seatIds);
  const exact = unit.length === asked.size && unit.every((s) => asked.has(s.seatId));
  return exact ? unit.length : null;
}
