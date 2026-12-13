import { venueZone } from '@eticketsgo/shared-types';

/** How many dates the reviewer's email lists before it says "and N more". */
export const REVIEW_EMAIL_DATE_LIMIT = 6;

/** The part of an event the reviewer's email needs, as read from the database. */
export interface ReviewFactsInput {
  isFree: boolean;
  venue: {
    name: string;
    city: string | null;
    country: string | null;
    timezone: string | null;
  } | null;
  sessions: {
    startsAt: Date;
    endsAt: Date;
    status?: string;
    ticketTypes: { priceMinor: number; currency: string; status?: string }[];
  }[];
}

/**
 * The facts a reviewer wants in the "event awaiting review" email, as plain payload fields.
 *
 * Raw values, not sentences: instants as ISO strings, money as minor units. The worker
 * formats them at dispatch in the admin's language (see `review-email.ts`), so the mail needs
 * no database read and an older payload that lacks these fields simply shows fewer rows.
 *
 * Times are VENUE times: the zone is the venue's own, else the only zone its country has, as
 * every other email resolves it (`venueZone`). It is carried as `timeZone` so the row can
 * name it; with no known zone the field is left out and the mail says UTC, never a guess.
 */
export function reviewFacts(event: ReviewFactsInput): Record<string, unknown> {
  const live = event.sessions
    .filter((s) => s.status !== 'CANCELLED')
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  const shown = live.slice(0, REVIEW_EMAIL_DATE_LIMIT);
  const last = live[live.length - 1];
  const zone = event.venue ? venueZone(event.venue.timezone, event.venue.country) : null;

  const prices = live
    .flatMap((s) => s.ticketTypes)
    .filter((tt) => tt.status === undefined || tt.status === 'ACTIVE');
  const currencies = new Set(prices.map((p) => p.currency));
  const single = currencies.size === 1 ? [...currencies][0] : null;
  const minors = prices.map((p) => p.priceMinor);

  return {
    ...(event.venue?.name ? { venueName: event.venue.name } : {}),
    ...(event.venue?.city ? { venueCity: event.venue.city } : {}),
    ...(zone ? { timeZone: zone } : {}),
    sessionCount: live.length,
    sessions: shown.map((s) => ({
      startsAt: s.startsAt.toISOString(),
      endsAt: s.endsAt.toISOString(),
    })),
    ...(last ? { lastStartsAt: last.startsAt.toISOString() } : {}),
    isFree: event.isFree,
    // Mixed currencies have no honest single range, so no price row rather than a wrong one.
    ...(single && minors.length > 0
      ? { currency: single, priceMinMinor: Math.min(...minors), priceMaxMinor: Math.max(...minors) }
      : {}),
  };
}
