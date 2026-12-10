import { Prisma } from '@prisma/client';
import type { RawQueryClient } from '../inventory/seated-availability';

/**
 * One honest set of seat numbers for a reserved-seating date, counted from its ShowSeat rows.
 *
 * - physical  seats in the room (aisles and gaps are not seats)
 * - sellable  physical minus every seat blocked for any reason (closed, hidden, house,
 *             maintenance, manual): AVAILABLE + HELD + SOLD
 * - sold      SOLD, even when the seat sits in a block that was later closed or hidden
 * - held      HELD in a checkout that has not expired
 * - available can be bought right now: AVAILABLE, plus HELD whose checkout has expired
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
}

export interface SeatStatusGroup {
  status: string;
  liveHold: boolean;
  n: number;
}

export const emptySessionSeatCounts = (): SessionSeatCounts => ({
  physical: 0,
  sellable: 0,
  sold: 0,
  held: 0,
  available: 0,
});

/** Add one grouped count to a date's tally. Exported for the unit test of the rules. */
export function addSeatGroup(c: SessionSeatCounts, g: SeatStatusGroup): void {
  c.physical += g.n;
  if (g.status === 'BLOCKED') return;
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
    { sessionId: string; status: string; liveHold: boolean; n: number }[]
  >(Prisma.sql`
    SELECT ss."eventSessionId" AS "sessionId",
           ss."status"         AS "status",
           (ss."status" = 'HELD' AND ss."holdExpiresAt" > ${now}) AS "liveHold",
           COUNT(*)::int       AS "n"
      FROM "ShowSeat" ss
      JOIN "Seat" s ON s."id" = ss."seatId"
     WHERE ss."eventSessionId" IN (${Prisma.join(sessionIds)})
       AND s."kind" <> 'GAP'
     GROUP BY 1, 2, 3
  `);
  for (const r of rows) {
    const c = out.get(r.sessionId) ?? emptySessionSeatCounts();
    out.set(r.sessionId, c);
    addSeatGroup(c, { status: r.status, liveHold: !!r.liveHold, n: Number(r.n) });
  }
  return out;
}
