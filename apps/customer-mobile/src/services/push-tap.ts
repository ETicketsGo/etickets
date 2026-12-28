import { resolveDeepLink } from './deep-links';

/**
 * Where a tapped push notification should open.
 *
 * The API puts a `path` in the notification data (`booking/<id>` or `event/<slug>`, see
 * apps/api .../push-content.ts). It is rebuilt here as an `etickets://` link and run through the
 * same resolver every other link uses, so a malformed or unexpected value resolves to nothing
 * instead of to a screen. Only booking and event targets are accepted from a push; the data is
 * untrusted input like any other link.
 *
 * Returns null when there is nowhere specific to go (the app simply opens).
 */
export function pushTapUrl(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const path = (data as Record<string, unknown>).path;
  if (typeof path !== 'string' || !/^(booking|event)\/[A-Za-z0-9-]{1,120}$/.test(path)) return null;
  const url = `etickets://${path}`;
  const resolved = resolveDeepLink(url, null);
  if (resolved.status !== 'ok') return null;
  const kind = resolved.target.kind;
  return kind === 'booking' || kind === 'event' ? url : null;
}

/**
 * The booking a push is about, when it is about one (confirmation, reminder, reschedule,
 * cancellation, refund). Used to refresh that booking when the push arrives or is tapped:
 * a screen that is already open does not remount, and the app does not refetch on focus,
 * so without it "Your refund is complete" opened a booking still showing the refund as
 * waiting and the ticket as valid (seen on a moto g31).
 *
 * Same rule as the API's own check (push-content.ts): an id as the API issues them, or
 * nothing. The data is untrusted input.
 */
export function pushBookingId(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const id = (data as Record<string, unknown>).bookingId;
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,119}$/.test(id) ? id : null;
}
