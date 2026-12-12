/**
 * When ticket sales for a session close.
 *
 * By default sales close when the session starts, as they always have. An organizer can opt an
 * event into selling while it is running (walk-ups, passers-by): sales then close a set number
 * of minutes before the session ENDS, and never earlier than the start. Cinema showtimes
 * (experienceType MOVIE) are out of scope and always close at the start.
 *
 * The one rule every sale path, listing and screen reads, so the booking gate, the counter, the
 * storefront and the apps cannot disagree about whether a session is still on sale.
 */

export interface SalesWindowSession {
  startsAt: Date | string;
  endsAt?: Date | string | null;
}

export interface SalesWindowEvent {
  sellDuringEvent?: boolean | null;
  sellDuringEventStopMinutes?: number | null;
  experienceType?: string | null;
}

/** The largest stop-before-end an organizer may set: one day, in minutes. */
export const SELL_DURING_EVENT_MAX_STOP_MINUTES = 1440;

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/** Whether this event keeps selling after a session starts. */
export function sellsDuringEvent(event: SalesWindowEvent | null | undefined): boolean {
  return !!event?.sellDuringEvent && event.experienceType !== 'MOVIE';
}

/** The moment ticket sales for this session close. */
export function salesCloseAt(
  session: SalesWindowSession,
  event: SalesWindowEvent | null | undefined,
): Date {
  const startsAt = toDate(session.startsAt);
  if (!sellsDuringEvent(event) || !session.endsAt) return startsAt;
  const stopMinutes = Math.max(0, Math.floor(event?.sellDuringEventStopMinutes ?? 0));
  const close = toDate(session.endsAt).getTime() - stopMinutes * 60_000;
  return new Date(Math.max(startsAt.getTime(), close));
}

/** Whether tickets for this session can still be bought at `now`. */
export function isSessionOnSale(
  session: SalesWindowSession,
  event: SalesWindowEvent | null | undefined,
  now: Date = new Date(),
): boolean {
  return now.getTime() < salesCloseAt(session, event).getTime();
}

/** Whether the session has started at `now` (it may still be on sale). */
export function hasSessionStarted(session: SalesWindowSession, now: Date = new Date()): boolean {
  return toDate(session.startsAt).getTime() <= now.getTime();
}
