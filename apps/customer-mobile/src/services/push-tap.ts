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
