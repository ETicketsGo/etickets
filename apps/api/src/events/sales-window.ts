import type { Prisma } from '@prisma/client';

export {
  hasSessionStarted,
  isSessionOnSale,
  salesCloseAt,
  sellsDuringEvent,
} from '@eticketsgo/shared-types';

/**
 * Sessions that may still be on sale at `now`, as a database filter.
 *
 * Either the session has not started, or it is running and its event keeps selling during the
 * event (never a cinema showtime). A superset: the stop-before-end minutes cannot be expressed
 * here, so any caller that shows or sells the session also checks `isSessionOnSale`.
 *
 * Returns an object with a single `OR`; callers that already have an `OR` put it in an `AND`.
 */
export function sessionMayBeOnSaleWhere(now: Date): Prisma.EventSessionWhereInput {
  return { OR: [{ startsAt: { gt: now } }, sessionRunningOnSaleWhere(now)] };
}

/**
 * Sessions running at `now` whose event keeps selling while it runs (never a cinema showtime).
 * The same superset caveat as `sessionMayBeOnSaleWhere`.
 */
export function sessionRunningOnSaleWhere(now: Date): Prisma.EventSessionWhereInput {
  return {
    startsAt: { lte: now },
    endsAt: { gt: now },
    event: { sellDuringEvent: true, experienceType: { not: 'MOVIE' } },
  };
}

/** The event fields the sales-window rule reads, for a Prisma `select`. */
export const SALES_WINDOW_EVENT_SELECT = {
  sellDuringEvent: true,
  sellDuringEventStopMinutes: true,
  experienceType: true,
} as const;
