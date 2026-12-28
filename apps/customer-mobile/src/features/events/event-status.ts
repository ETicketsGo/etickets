import { t } from '@/i18n';
import type { EventDetail } from './schema';

/**
 * Whether an event is over, and what the ticket panel says when there is nothing to buy.
 *
 * The API answers an ended event with `ended: true` and no sessions (it used to answer 404),
 * and the website then says "This event has ended". The app read only the empty session list
 * and told the buyer "Tickets are not on sale for this event yet", which reads as if tickets
 * were still to come. The two cases are now told apart:
 *
 *   ended          -> "This event has ended" and "Tickets are no longer on sale."
 *   no dates yet   -> "Tickets are not on sale for this event yet."
 *
 * The copy matches the storefront catalogue (event.endedTitle, endedOn, endedHint,
 * endedBrowse), in the app's own plain ASCII.
 */

export const ENDED_TITLE = 'This event has ended';
export const ENDED_HINT = 'Tickets are no longer on sale.';
export const ENDED_BROWSE = 'Find upcoming events';
export const NOT_ON_SALE_YET = 'Tickets are not on sale for this event yet.';

/** The same four lines in the language in use (the constants above are the English wording). */
export const endedTitleText = () => t('storefront.event.endedTitle');
export const endedHintText = () => t('storefront.event.endedHint');
export const endedBrowseText = () => t('storefront.event.endedBrowse');
export const notOnSaleYetText = () => t('mobileEvents.status.notOnSaleYet');

type EndedInput = Pick<EventDetail, 'ended' | 'sessions'>;

/**
 * The server's `ended` decides. Should an API ever send sessions without the flag, an
 * event whose every listed date has finished is ended too, so a past date is never offered.
 */
export function isEventEnded(event: EndedInput, now: Date = new Date()): boolean {
  if (event.ended) return true;
  if (event.sessions.length === 0) return false;
  return event.sessions.every((s) => {
    const end = Date.parse(s.endsAt);
    return Number.isFinite(end) && end < now.getTime();
  });
}

/** "It ended on 14 Nov 2026. Tickets are no longer on sale.", or the hint without a date. */
export function endedMessage(
  endedAt: string | null | undefined,
  formatDate: (value: string) => string,
): string {
  if (!endedAt || !Number.isFinite(Date.parse(endedAt))) return endedHintText();
  return t('storefront.event.endedOn', { date: formatDate(endedAt) });
}
