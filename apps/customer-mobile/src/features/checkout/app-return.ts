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
 *    session sees the link and re-reads the booking), so the router must not ALSO navigate.
 *  - Anything else (cold start after Android closed the app, or the link opened again later):
 *    go straight to the booking screen, which reads the status from the server.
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

/** Called by checkout around the browser session. */
export function setAwaitingCheckoutReturn(bookingId: string | null): void {
  waitingFor = bookingId;
}

/**
 * The router's view of an incoming link (expo-router `+native-intent` redirectSystemPath).
 * Returns the path to open, or null to open nothing (checkout is handling it).
 */
export function routeForIncomingLink(url: string, initial: boolean): string | null {
  const back = parseCheckoutReturn(url);
  if (!back) return url;
  if (!initial && waitingFor === back.bookingId) return null;
  return `/booking/${back.bookingId}`;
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
