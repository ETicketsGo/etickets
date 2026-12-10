import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppException, ErrorCodes } from '../common/errors';

/**
 * Boxes, tables and booths are sold whole.
 *
 * A block marked `soldWhole` sells each row as one unit. A hold that takes any seat of such a
 * row must take every open seat of it (a seat the event closed, or a house seat, is not part
 * of the unit, and neither is a seat already sold, so a box with one seat refunded out of it
 * can still be sold; a seat in somebody's checkout IS part of it, so a box is never split
 * between two buyers). Checked inside the booking transaction, before the conditional hold, so it
 * holds for every caller - the seat map, the API, the box office. The hold itself is unchanged:
 * one `UPDATE ... WHERE status = 'AVAILABLE'` over all the seats, all or nothing, so two
 * buyers can never split a box between them.
 */
export async function assertWholeRows(
  tx: Prisma.TransactionClient,
  eventSessionId: string,
  seatIds: string[],
): Promise<void> {
  if (seatIds.length === 0) return;
  const seats = await tx.$queryRaw<
    {
      seatId: string;
      rowId: string;
      row: string;
      section: string;
      arrangement: string;
      open: boolean;
    }[]
  >`
    SELECT s."id"            AS "seatId",
           r."id"            AS "rowId",
           r."label"         AS "row",
           sec."name"        AS "section",
           sec."arrangement" AS "arrangement",
           (ss."status" NOT IN ('BLOCKED', 'SOLD')) AS "open"
      FROM "Seat" s
      JOIN "SeatRow" r       ON r."id" = s."rowId"
      JOIN "SeatSection" sec ON sec."id" = r."sectionId"
      JOIN "ShowSeat" ss     ON ss."seatId" = s."id" AND ss."eventSessionId" = ${eventSessionId}
     WHERE sec."soldWhole"
       AND s."kind" <> 'GAP'
       AND r."id" IN (SELECT s2."rowId" FROM "Seat" s2 WHERE s2."id" IN (${Prisma.join(seatIds)}))
  `;
  if (seats.length === 0) return;
  const asked = new Set(seatIds);
  const byRow = new Map<string, typeof seats>();
  for (const seat of seats) byRow.set(seat.rowId, [...(byRow.get(seat.rowId) ?? []), seat]);
  for (const row of byRow.values()) {
    const unit = row.filter((s) => s.open);
    if (unit.every((s) => asked.has(s.seatId))) continue;
    const { section, row: label, arrangement } = row[0];
    const noun = arrangement === 'TABLES' ? 'table' : arrangement === 'BOOTHS' ? 'booth' : 'box';
    throw new AppException(
      ErrorCodes.VALIDATION_FAILED,
      `${section} ${label} is a ${noun} sold as a whole. Choose all ${unit.length} of its seats.`,
      HttpStatus.BAD_REQUEST,
      { eventSessionId, section, row: label, seats: unit.length },
    );
  }
}
