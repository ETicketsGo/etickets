import { z } from 'zod';
import { shareTokenSchema } from '@/features/bookings/transfer';

/**
 * Deep-link parsing and validation.
 *
 * A deep link is untrusted input that arrives from outside the app — a browser, an
 * email, another app, a QR code someone printed. It can name any route with any
 * parameter. So this module does two things and refuses to do a third:
 *
 *   1. It maps ONLY a fixed allow-list of paths to in-app routes. An unknown path
 *      resolves to a fallback, never to whatever the URL said.
 *   2. It validates every parameter's shape before the route sees it.
 *   3. It never returns an external URL for the app to open. A link that could make
 *      the app fetch or navigate to an arbitrary host is a redirector, and building one
 *      into a ticketing app is how phishing gets a trusted wrapper.
 *
 * Authorization is NOT done here and cannot be. A link naming booking `bk_123` proves
 * nothing about who is holding the phone — the booking screen loads it through the
 * authenticated API, and the server decides whether this user may see it. An id in a
 * URL is a claim, not a permission.
 */

/** Ids the API issues are cuids: `c` followed by base36. Anything else is not ours. */
const idSchema = z
  .string()
  .min(8)
  .max(64)
  .regex(/^[a-z0-9]+$/i, 'not an identifier');

/**
 * An organizer id the API could have issued: anything else is not worth asking for. One pattern
 * for the deep link AND the organizer screen, so a link the app accepts is a page it loads.
 */
export const ORGANIZER_ID = /^[A-Za-z0-9]{8,64}$/;

/**
 * Slugs are lowercase alphanumerics and hyphens. Bounded and anchored, so a slug cannot
 * carry a traversal (`../`), a scheme, or a query string into a route parameter.
 */
const slugSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'not a slug');

export type DeepLinkTarget =
  | { kind: 'event'; slug: string }
  | { kind: 'movie'; slug: string }
  | { kind: 'organizer'; organizerId: string }
  | { kind: 'session-seats'; sessionId: string; slug?: string }
  | { kind: 'booking'; bookingId: string }
  /** A ticket share or transfer link (the website's /share/<token>). */
  | { kind: 'share'; token: string }
  | { kind: 'tickets' }
  /** `country` (ISO code) comes from a web city page link and sets the location to it. */
  | { kind: 'search'; query?: string; country?: string }
  | { kind: 'login'; email?: string }
  | { kind: 'register'; email?: string }
  | { kind: 'home' };

export type DeepLinkResolution =
  | { status: 'ok'; target: DeepLinkTarget; requiresAuth: boolean }
  | { status: 'unknown'; reason: string; target: DeepLinkTarget }
  | { status: 'rejected'; reason: string };

/** Country segments of the web's city pages (/events/<country>/<city>). */
const COUNTRY_CODES = new Set(['in', 'us', 'ca']);

/** The fallback for anything unrecognised: Home, never the URL's own suggestion. */
const HOME: DeepLinkTarget = { kind: 'home' };

/**
 * Schemes this app will parse. `etickets://` is the custom scheme; https is the
 * universal/app-link form. Expo Go and dev clients also produce `exp://`.
 *
 * Anything else — javascript:, file:, intent:, content: — is rejected outright rather
 * than being allowed to reach the router.
 */
const ALLOWED_SCHEMES = new Set(['etickets:', 'https:', 'exp:', 'http:']);

/**
 * Resolve an incoming URL to an in-app destination.
 *
 * Returns a discriminated result rather than throwing, because the three outcomes need
 * different handling: navigate, navigate-to-fallback-and-say-nothing, or refuse.
 */
export function resolveDeepLink(url: string, webHost?: string | null): DeepLinkResolution {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { status: 'rejected', reason: 'Not a valid URL' };
  }

  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    return { status: 'rejected', reason: `Unsupported scheme ${parsed.protocol}` };
  }

  /**
   * For an https link, the host must be OUR host. Without this check the app would
   * happily treat https://evil.example/booking/x as its own deep link and open a
   * booking screen from a page the user was phished onto. When no web host is
   * configured (dev builds), https links are not accepted at all rather than accepted
   * from anywhere.
   */
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
    if (!webHost) {
      return { status: 'rejected', reason: 'No universal-link host is configured' };
    }
    if (parsed.hostname.toLowerCase() !== webHost.toLowerCase()) {
      return { status: 'rejected', reason: `Unexpected host ${parsed.hostname}` };
    }
  }

  /**
   * Custom-scheme URLs put the first path element in `hostname`
   * ("etickets://booking/123" → hostname "booking"), while https URLs put everything in
   * `pathname`. Normalising both to a segment list keeps one set of rules for both.
   */
  const segments = [
    ...(parsed.protocol === 'etickets:' || parsed.protocol === 'exp:'
      ? [parsed.hostname].filter(Boolean)
      : []),
    ...parsed.pathname.split('/').filter(Boolean),
  ].map((s) => decodeURIComponent(s));

  if (segments.length === 0) return { status: 'ok', target: HOME, requiresAuth: false };

  const [head, ...rest] = segments;
  const params = parsed.searchParams;

  switch (head) {
    case 'event':
    case 'events': {
      // /events/<in|us|ca>/<city> is a web city page, not an event. Open Explore with the
      // city's name as the search, rather than reading the country code as an event slug.
      // Following the link is an explicit choice of that country: without it a phone set to
      // the United States searched "hyderabad" among US events and found nothing.
      if (head === 'events' && COUNTRY_CODES.has(rest[0] ?? '')) {
        const city = slugSchema.safeParse(rest[1] ?? '');
        return {
          status: 'ok',
          target: {
            kind: 'search',
            query: city.success ? city.data.replace(/-/g, ' ') : undefined,
            country: (rest[0] as string).toUpperCase(),
          },
          requiresAuth: false,
        };
      }
      const slug = slugSchema.safeParse(rest[0]);
      if (!slug.success) return unknown('Event link had no valid slug');
      return { status: 'ok', target: { kind: 'event', slug: slug.data }, requiresAuth: false };
    }

    case 'movie':
    case 'movies': {
      const slug = slugSchema.safeParse(rest[0]);
      if (!slug.success) return unknown('Movie link had no valid slug');
      return { status: 'ok', target: { kind: 'movie', slug: slug.data }, requiresAuth: false };
    }

    case 'organizer':
    case 'organizers': {
      const id = z.string().regex(ORGANIZER_ID).safeParse(rest[0]);
      if (!id.success) return unknown('Organizer link had no valid id');
      return {
        status: 'ok',
        target: { kind: 'organizer', organizerId: id.data },
        requiresAuth: false,
      };
    }

    case 'session': {
      // /session/:id/seats
      const id = idSchema.safeParse(rest[0]);
      if (!id.success || rest[1] !== 'seats') return unknown('Session link was not a seats link');
      const slug = slugSchema.safeParse(params.get('slug') ?? '');
      return {
        status: 'ok',
        target: {
          kind: 'session-seats',
          sessionId: id.data,
          slug: slug.success ? slug.data : undefined,
        },
        requiresAuth: false,
      };
    }

    case 'booking':
    case 'bookings': {
      const id = idSchema.safeParse(rest[0]);
      if (!id.success) return unknown('Booking link had no valid id');
      // This is the payment-return target as well: the browser hands control back to
      // etickets://booking/<id>, and that screen re-reads the booking from the server
      // rather than trusting the return itself as proof of payment.
      return {
        status: 'ok',
        target: { kind: 'booking', bookingId: id.data },
        requiresAuth: true,
      };
    }

    case 'checkout': {
      // The hosted checkout's way back (Stripe on Android): checkout/return|cancel?booking=<id>.
      // It opens the booking, which reads the payment status from the server; the link itself
      // proves nothing. Any other checkout link is not one we send.
      if (rest.length !== 1 || (rest[0] !== 'return' && rest[0] !== 'cancel')) {
        return unknown('Checkout link was not a return link');
      }
      const id = idSchema.safeParse(params.get('booking') ?? '');
      if (!id.success) return unknown('Checkout return had no valid booking id');
      return {
        status: 'ok',
        target: { kind: 'booking', bookingId: id.data },
        requiresAuth: true,
      };
    }

    case 'tickets':
      return { status: 'ok', target: { kind: 'tickets' }, requiresAuth: true };

    case 'share': {
      // Readable signed out, as on the website; accepting a transfer asks for sign-in there.
      const token = shareTokenSchema.safeParse(rest[0] ?? '');
      if (!token.success || rest.length !== 1) return unknown('Share link had no valid token');
      return { status: 'ok', target: { kind: 'share', token: token.data }, requiresAuth: false };
    }

    case 'search': {
      const raw = params.get('q');
      // Bounded, and stripped of control characters: it goes straight into a text input
      // and into a query string, and a newline or a NUL in either is only ever probing.
      const query = raw ? raw.replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 120) : undefined;
      return { status: 'ok', target: { kind: 'search', query }, requiresAuth: false };
    }

    case 'login':
    case 'register': {
      const email = z
        .string()
        .email()
        .max(200)
        .safeParse(params.get('email') ?? '');
      return {
        status: 'ok',
        target: {
          kind: head === 'login' ? 'login' : 'register',
          email: email.success ? email.data : undefined,
        },
        requiresAuth: false,
      };
    }

    case '':
    case 'home':
      return { status: 'ok', target: HOME, requiresAuth: false };

    default:
      return unknown(`No route for "${head}"`);
  }
}

function unknown(reason: string): DeepLinkResolution {
  // Unknown still lands the user somewhere sensible; it is not an error they caused.
  return { status: 'unknown', reason, target: HOME };
}

/**
 * The in-app path for a resolved target.
 *
 * Kept separate from resolution so the routes can be tested as pure data, and so a
 * caller cannot skip validation and hand the router a raw URL.
 */
export function targetToHref(target: DeepLinkTarget): {
  pathname: string;
  params?: Record<string, string>;
} {
  switch (target.kind) {
    case 'event':
      return { pathname: '/event/[slug]', params: { slug: target.slug } };
    case 'movie':
      return { pathname: '/movie/[slug]', params: { slug: target.slug } };
    case 'organizer':
      return { pathname: '/organizer/[id]', params: { id: target.organizerId } };
    case 'session-seats':
      return {
        pathname: '/session/[id]/seats',
        params: { id: target.sessionId, ...(target.slug ? { slug: target.slug } : {}) },
      };
    case 'booking':
      return { pathname: '/booking/[id]', params: { id: target.bookingId } };
    case 'share':
      return { pathname: '/share/[token]', params: { token: target.token } };
    case 'tickets':
      return { pathname: '/(tabs)/tickets' };
    case 'search':
      return {
        pathname: '/(tabs)/search',
        ...(target.query ? { params: { q: target.query } } : {}),
      };
    case 'login':
      return {
        pathname: '/(auth)/login',
        ...(target.email ? { params: { email: target.email } } : {}),
      };
    case 'register':
      return {
        pathname: '/(auth)/register',
        ...(target.email ? { params: { email: target.email } } : {}),
      };
    case 'home':
    default:
      return { pathname: '/(tabs)' };
  }
}

/**
 * The path the router shows for a target (what expo-router's usePathname() returns there),
 * or null when the link carries a value the path does not show (a search query, an email to
 * prefill), so "already showing" cannot be decided from the path alone.
 *
 * Used to skip a link to the screen that is already open: the same callback arriving twice,
 * or a link tapped again while its page is showing. A link to a page the user has since left
 * opens it again, as it should.
 */
export function targetPath(target: DeepLinkTarget): string | null {
  switch (target.kind) {
    case 'event':
      return `/event/${target.slug}`;
    case 'movie':
      return `/movie/${target.slug}`;
    case 'organizer':
      return `/organizer/${target.organizerId}`;
    case 'session-seats':
      return `/session/${target.sessionId}/seats`;
    case 'booking':
      return `/booking/${target.bookingId}`;
    case 'share':
      return `/share/${target.token}`;
    case 'tickets':
      return '/tickets';
    case 'home':
      return '/';
    default:
      return null;
  }
}
