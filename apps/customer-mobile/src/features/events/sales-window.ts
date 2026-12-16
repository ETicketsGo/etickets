import { t } from '@/i18n';
import type { EventSession } from './schema';

/**
 * A running session that is still on sale: an event whose organizer keeps selling after the
 * start (walk-ups, passers-by). The API decides when sales close (`salesCloseAt`); the app only
 * reads it. The same copy as the storefront (event.sessionOnNow, event.startedNoRefund), in the
 * app's plain ASCII.
 */

export const STARTED_NO_REFUND =
  'This event has already started. Tickets bought now cannot be cancelled for a refund.';

/** The same line in the language in use. */
export const startedNoRefundText = () => t('storefront.event.startedNoRefund');

type Facts = Pick<EventSession, 'startsAt' | 'salesCloseAt'>;

/** Started, and tickets can still be bought. */
export function isRunningOnSale(session: Facts, now: Date = new Date()): boolean {
  const start = Date.parse(session.startsAt);
  const close = Date.parse(session.salesCloseAt ?? session.startsAt);
  return start <= now.getTime() && now.getTime() < close;
}

/** "Started at 6:00 pm - tickets on sale until 9:00 pm", or null for a session not running. */
export function onNowText(
  session: Facts,
  formatTime: (value: string) => string,
  now: Date = new Date(),
): string | null {
  if (!isRunningOnSale(session, now)) return null;
  return t('storefront.event.sessionOnNow', {
    start: formatTime(session.startsAt),
    close: formatTime(session.salesCloseAt ?? session.startsAt),
  });
}
