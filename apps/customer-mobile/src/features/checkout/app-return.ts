/**
 * Coming back from a hosted checkout (Stripe) to the app.
 *
 * The flow, end to end:
 *  1. The app asks the API to pay with `returnTo: 'app'` (Android only). Where the environment
 *     allows it (APP_CHECKOUT_RETURN_ENABLED), the API marks Stripe's return URLs `via=app`.
 *  2. Stripe sends the buyer to the website's /checkout/success or /checkout/cancel page. That
 *     page, on an Android browser, hands over to `etickets://checkout/return?booking=<id>` (or
 *     `/cancel`), and shows an "Open the app" button in case the browser did not.
 *  3. The app receives that link here. It carries ONLY a booking id: whether anything was paid
 *     is read from the API, which answers only the booking's owner. A forged link can at most
 *     open a booking screen that then refuses to show someone else's booking.
 *
 * Who handles the link depends on what the app is doing:
 *  - Checkout is waiting on the browser for this booking: the checkout screen does (its browser
 *    session sees the link and re-reads the booking), so nothing else may ALSO navigate.
 *  - Anything else (cold start after Android closed the app, or the link opened again later):
 *    the deep-link handler opens the booking screen, which reads the status from the server.
 *    Exactly one handler navigates: the router itself never opens these links.
 */

const BOOKING_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type CheckoutReturn = { kind: 'return' | 'cancel'; bookingId: string };

/** The checkout return a link describes, or null for any other link. */
export function parseCheckoutReturn(url: string): CheckoutReturn | null {
  // Accept the full link (etickets://checkout/return?...) and a bare path (/checkout/return?...).
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?\/?checkout\/(return|cancel)\/?\?(.*)$/i.exec(url.trim());
  if (!m) return null;
  const kind = m[1].toLowerCase() as CheckoutReturn['kind'];
  const query = m[2].split('#')[0];
  let bookingId: string | null = null;
  for (const pair of query.split('&')) {
    const [k, v = ''] = pair.split('=');
    if (k === 'booking') {
      try {
        bookingId = decodeURIComponent(v);
      } catch {
        return null;
      }
    }
  }
  if (!bookingId || !BOOKING_ID.test(bookingId)) return null;
  return { kind, bookingId };
}

/** The booking a checkout screen is waiting for the browser to return, if any. */
let waitingFor: string | null = null;
/** The booking the last browser session was for, and when it ended. */
let released: { bookingId: string; at: number } | null = null;

/**
 * How long after the browser session ends its return link still belongs to checkout. On
 * Android the session can end because the app came back to the foreground, a moment BEFORE
 * the link itself is delivered; checkout is already reading the booking by then.
 */
export const RETURN_GRACE_MS = 15_000;

/** Called by checkout around the browser session. */
export function setAwaitingCheckoutReturn(bookingId: string | null, now = Date.now()): void {
  if (bookingId === null && waitingFor !== null) released = { bookingId: waitingFor, at: now };
  waitingFor = bookingId;
}

/** Whether checkout is (or was just now) waiting for this return link, so nothing else acts on it. */
export function isAwaitedCheckoutReturn(url: string, now = Date.now()): boolean {
  const back = parseCheckoutReturn(url);
  if (!back) return false;
  if (waitingFor === back.bookingId) return true;
  return (
    released !== null &&
    released.bookingId === back.bookingId &&
    now - released.at < RETURN_GRACE_MS
  );
}

/** Any link shaped like a checkout return, valid or not. */
export function isCheckoutReturnPath(path: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/)?\/?checkout\/(?:return|cancel)(?:[/?#]|$)/i.test(path.trim());
}

/**
 * The router's view of an incoming link (expo-router `+native-intent` redirectSystemPath).
 *
 * A checkout return link is never opened by the router: `/checkout` is the checkout screen, and
 * the router knows nothing about sign-in. The app's deep-link handler (use-deep-links.ts) takes
 * it instead: it validates the booking id, opens the booking screen (after sign-in if needed),
 * and leaves it alone when checkout is waiting for it. Every other link passes unchanged.
 */
export function routeForIncomingLink(path: string): string | null {
  return isCheckoutReturnPath(path) ? null : path;
}

/**
 * The prefix the checkout's browser session watches for. The website sends
 * `<scheme>://checkout/return?...` or `/cancel?...`; both end the session.
 */
export function checkoutReturnPrefix(scheme: string): string {
  return `${scheme}://checkout/`;
}

/** Whether the link the browser handed back says the buyer cancelled. */
export function isCancelReturn(url: string | undefined): boolean {
  return url ? parseCheckoutReturn(url)?.kind === 'cancel' : false;
}
