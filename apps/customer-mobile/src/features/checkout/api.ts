import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as WebBrowser from 'expo-web-browser';
import * as Linking from 'expo-linking';
import * as Crypto from 'expo-crypto';
import { Platform } from 'react-native';
import { t } from '@/i18n';
import { apiClient } from '@/services/api-client';
import { postParsed } from '@/services/http';
import { bookingKeys } from '@/features/bookings/api';
import { openRazorpayCheckout } from '@/services/razorpay-checkout';
import { eventKeys } from '@/features/events/api';
import type { AddOnLine } from '@/features/events/add-ons';
import type { BundleLine } from '@/features/events/bundles';
import type { EventDetail } from '@/features/events/schema';
import {
  SeatSelectionUnavailableError,
  findSessionInEvents,
  isQuantityOnlyForSeatedSession,
} from '@/features/events/seating';
import {
  createBookingResponseSchema,
  paymentIntentSchema,
  quoteSchema,
  type CreateBookingResponse,
  type PaymentIntent,
} from './schema';
import { isCancelReturn, setAwaitingCheckoutReturn } from './app-return';

export interface CartItem {
  ticketTypeId: string;
  quantity: number;
  /**
   * Reserved-seating lines only. The API's createBookingSchema enforces
   * seatIds.length === quantity, and a seat-based session will not accept a line
   * without them — general-admission lines must omit the field entirely rather than
   * send an empty array.
   */
  seatIds?: string[];
}

export interface CreateBookingArgs {
  eventSessionId: string;
  items: CartItem[];
  /** Signed in, the server fills these from the account when they are left out (2026-12-24). */
  buyerName?: string;
  buyerEmail?: string;
  couponCode?: string;
  /** Add-ons chosen with the tickets, as the website sends them. Omitted when there are none. */
  addOns?: AddOnLine[];
  /** Bundles chosen with the tickets, as the website sends them. Omitted when there are none. */
  bundles?: BundleLine[];
  /** How the buyer arrived (`push` after a follower push tap). The server keeps allow-listed values only. */
  source?: string;
}

/**
 * Create the booking and its inventory hold.
 *
 * The idempotency key is generated once per attempt and REUSED across retries, which is
 * the whole point: a request that times out on a flaky mobile connection has very
 * possibly succeeded server-side, and retrying with a fresh key would hold a second set
 * of seats and, after payment, charge twice. A phone loses its connection mid-request
 * often enough that this is a routine case, not an edge one.
 */
export function useCreateBooking() {
  const queryClient = useQueryClient();

  return useMutation<
    CreateBookingResponse,
    unknown,
    CreateBookingArgs & { idempotencyKey: string }
  >({
    mutationFn: async ({ idempotencyKey, ...body }) => {
      /*
        A seated show booked by quantity is refused before anything is held.

        The event screen offers a quantity stepper to any session it does not treat as a
        cinema, so a seated theatre show reached checkout as "2 × Stalls" and the API refused
        it after the buyer had filled in their details. The session was loaded to get here,
        so its `seatBased` is in the cache; when it is not, the API still decides.
      */
      const cachedEvents = queryClient
        .getQueriesData<EventDetail>({ queryKey: eventKeys.all })
        .map(([, event]) => event);
      const session = findSessionInEvents(cachedEvents, body.eventSessionId);
      if (isQuantityOnlyForSeatedSession(session, body.items)) {
        throw new SeatSelectionUnavailableError();
      }

      const { data } = await apiClient.post('/bookings', body, {
        headers: { 'idempotency-key': idempotencyKey },
      });
      const parsed = createBookingResponseSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error(t('mobileBooking.checkout.bookingNotUnderstood'));
      }
      return parsed.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: bookingKeys.all });
    },
  });
}

/**
 * The server's price for this cart, before anything is held. Public on the API, so it
 * works before sign-in too. The total on the Pay button comes from here until the
 * booking exists, and from the booking after: never from arithmetic in the app.
 */
export function useQuote(
  eventSessionId: string | undefined,
  items: CartItem[],
  couponCode: string | null,
  options: { staleTime?: number; addOns?: AddOnLine[]; bundles?: BundleLine[] } = {},
) {
  const addOns = options.addOns ?? [];
  const bundles = options.bundles ?? [];
  return useQuery({
    queryKey: ['quote', eventSessionId, items, couponCode, addOns, bundles] as const,
    queryFn: () =>
      postParsed(
        '/bookings/quote',
        {
          eventSessionId,
          items,
          ...(addOns.length ? { addOns } : {}),
          ...(bundles.length ? { bundles } : {}),
          ...(couponCode ? { couponCode } : {}),
        },
        quoteSchema,
      ),
    // As on the website: tickets, add-ons or bundles, any one is a cart worth pricing.
    enabled: Boolean(eventSessionId) && items.length + addOns.length + bundles.length > 0,
    staleTime: options.staleTime ?? 30_000,
  });
}

/** A fresh idempotency key. Call once when a checkout attempt begins, never per retry. */
export function newIdempotencyKey(): string {
  return Crypto.randomUUID();
}

/**
 * Ask the API to start a payment. The response says where to send the user.
 *
 * The client deliberately has no provider knowledge. See schema.ts for why the URL
 * rather than a provider name is the contract.
 */
export function useStartPayment() {
  return useMutation<PaymentIntent, unknown, string>({
    mutationFn: (bookingId) =>
      postParsed(`/bookings/${bookingId}/pay`, payRequestBody(), paymentIntentSchema),
  });
}

/**
 * The pay request. On Android it asks for the hosted checkout (Stripe) to hand the buyer back
 * to this app instead of leaving them on the website (see ./app-return.ts). A fixed value, never
 * a URL: where the app is lives in the server's configuration. An API that does not offer app
 * return (or has it switched off) ignores it and pays exactly as before.
 */
export function payRequestBody(os: string = Platform.OS): { returnTo?: 'app' } {
  return os === 'android' ? { returnTo: 'app' } : {};
}

/**
 * What happened on the device. None of these says the booking is paid: 'completed' means
 * the buyer finished the provider's steps, 'failed' that the provider said no. The
 * booking's status on the server is the only answer, and the caller reads it next.
 */
export type PaymentOutcome =
  | { kind: 'completed' }
  | { kind: 'dismissed' }
  | { kind: 'failed'; reason: string | null }
  | { kind: 'unsupported'; reason: string };

/**
 * Follow whatever `clientActionUrl` the backend returned.
 *
 * A relative path is an action on our own API and is POSTed with the user's credentials
 * attached — in QA that is the mock gateway, which settles the booking without money
 * moving. An absolute URL is a hosted provider page and opens in an in-app browser
 * (SFSafariViewController / Custom Tabs) rather than a WebView, because a payment page
 * must be able to show the user a real address bar and a real padlock, and because card
 * autofill and bank 3-D Secure apps only work in the system browser.
 */
export async function followPaymentAction(
  action: PaymentIntent,
  returnUrl: string,
  bookingId?: string,
): Promise<PaymentOutcome> {
  /*
    A Razorpay order. Checked before the URL because in this response clientActionUrl is
    the order id, which the checks below would refuse as "not a secure web address".
  */
  if (action.razorpay) {
    if (!bookingId) {
      return { kind: 'unsupported', reason: t('mobileBooking.checkout.noLink') };
    }
    const result = await openRazorpayCheckout(action.razorpay);
    if (result.kind === 'not-paid') return { kind: 'failed', reason: result.reason };
    try {
      // The signature check. It records the attempt and does NOT issue tickets: the
      // signed webhook confirms the booking. A failure here is not a failed payment
      // either, because the webhook may still arrive.
      await apiClient.post(`/bookings/${bookingId}/payments/razorpay/verify`, result.response);
    } catch {
      // Fall through: the booking status read that follows decides.
    }
    return { kind: 'completed' };
  }

  const url = action.clientActionUrl;
  if (!url) {
    return { kind: 'unsupported', reason: t('mobileBooking.checkout.noAction') };
  }

  if (url.startsWith('/')) {
    // Strip the API's global prefix: the URL is absolute from the host root
    // ("/api/payments/..."), while apiClient's baseURL already ends in "/api".
    const path = url.replace(/^\/api/, '');
    // The `{}` is REQUIRED, not decoration. Without a second argument axios sends no
    // request body at all, Nest hands `@Body()` `undefined`, and a Zod object schema
    // rejects undefined even when every field in it has a default — so the mock
    // gateway's `{ outcome: enum.default('succeeded') }` schema 400s before any payment
    // logic runs. This broke the entire booking flow on Android: the user reached
    // "Continue to payment" and got "The request failed validation." with a real hold
    // already placed on their seats and no way forward. Caught on a physical Android
    // runtime; no test covered the request shape, only the branch that was taken.
    await apiClient.post(path, {});
    return { kind: 'completed' };
  }

  if (!url.startsWith('https://')) {
    // Refusing anything that is not https is a deliberate backstop: this URL comes from
    // the network, and following an arbitrary scheme would let a compromised response
    // launch an intent or a deep link of its choosing.
    return { kind: 'unsupported', reason: t('mobileBooking.checkout.notSecure') };
  }

  // While the browser is open, a return link for this booking is the checkout's to handle;
  // the deep-link handler leaves it alone (app-return.ts, isAwaitedCheckoutReturn).
  setAwaitingCheckoutReturn(bookingId ?? null);
  let result: WebBrowser.WebBrowserAuthSessionResult;
  try {
    result = await WebBrowser.openAuthSessionAsync(url, returnUrl);
  } finally {
    setAwaitingCheckoutReturn(null);
  }
  // 'success' means the browser handed control back via returnUrl. It does NOT mean the
  // payment succeeded — only the API's booking status can say that, which is why the
  // checkout screen re-reads the booking rather than trusting this. A return through the
  // checkout's cancel page is a buyer who left without paying: the caller asks the server and
  // says "not completed" unless the server says otherwise.
  if (result.type !== 'success') return { kind: 'dismissed' };
  return isCancelReturn(result.url) ? { kind: 'dismissed' } : { kind: 'completed' };
}

/**
 * What the checkout's browser session waits for: the website hands a hosted checkout back as
 * `etickets://checkout/return?booking=<id>` or `.../cancel?...` (app-return.ts), and either
 * ends the session. The booking id in it is not trusted: the checkout re-reads its own booking.
 *
 * Built with Linking.createURL rather than a hand-written "etickets://" so it follows the
 * app's configured scheme.
 */
export function paymentReturnUrl(): string {
  return Linking.createURL('checkout/');
}
