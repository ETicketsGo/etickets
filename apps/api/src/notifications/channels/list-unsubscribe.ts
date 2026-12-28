import { NotificationType } from '@eticketsgo/shared-types';

/**
 * The notification types that carry RFC 8058 one-click unsubscribe headers, and the one rule
 * that builds them from a payload.
 *
 * Optional mail that a person can stop (today only "How was it?") must say so in the headers
 * as well as in the footer: mail providers show their own "Unsubscribe" button from
 * `List-Unsubscribe`, and bulk-sender rules expect the one-click POST form. A ticket, a refund
 * or a sign-in code must never carry them, so this is an allowlist by TYPE, like `reply-to.ts`.
 *
 * The URL comes from the producer (built by `buildUnsubscribeLinks`), and is accepted only as
 * an https link to the API's own one-click endpoint, `/public/unsubscribe/<token>`, with no
 * query or fragment. Anything else is dropped and the message still goes, without headers.
 */
const ONE_CLICK_TYPES: ReadonlySet<NotificationType> = new Set([NotificationType.FEEDBACK_REQUEST]);

export function listUnsubscribeFor(
  type: NotificationType,
  payload: Record<string, unknown> | null | undefined,
): { 'List-Unsubscribe': string; 'List-Unsubscribe-Post': string } | null {
  if (!ONE_CLICK_TYPES.has(type)) return null;
  const raw = payload?.oneClickUnsubscribeUrl;
  if (typeof raw !== 'string' || /\s/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.search || url.hash || url.username || url.password) {
    return null;
  }
  if (!/\/public\/unsubscribe\/[A-Za-z0-9._~-]+$/.test(url.pathname)) return null;
  return {
    'List-Unsubscribe': `<${url.toString()}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}
