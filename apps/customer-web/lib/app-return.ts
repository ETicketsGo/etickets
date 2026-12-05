import { runtimeValue } from '@eticketsgo/web-kit/runtime-config';

/**
 * Where a hosted checkout opened from the native app sends the buyer back to.
 *
 * The API marks such a return `?via=app` (apps/api stripe-payment.provider `returnUrl`). This
 * page then hands the booking id to the app's own scheme, and the app asks the server what
 * happened: the return itself is never evidence of payment, here or in the app.
 *
 * Two apps can open a checkout: the iOS app (APP_RETURN_SCHEME, `etgnative*`) and the Android
 * app (APP_RETURN_SCHEME_ANDROID, `etickets`). The page is open in the browser the app
 * launched (Safari's auth session on iOS, a Chrome Custom Tab on Android), so the browser's
 * platform says which app is waiting. A device that reports itself wrongly can only send its
 * own buyer to the other platform's scheme, which nothing on that device answers.
 *
 * Not an open redirect: each scheme comes from configuration and must be one of the apps' own
 * (below), the path is fixed, and the only thing carried over is a booking id that looks like
 * one. Unset configuration means no app return on that platform: the page is the fallback.
 */
const APP_SCHEMES = new Set(['etgnative', 'etgnative-qa', 'etgnative-mock', 'etickets']);
const BOOKING_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type AppReturnSchemes = {
  /** The iOS app's scheme (and, before Android had one, the only app scheme). */
  ios?: string;
  android?: string;
  /** The browser's user agent. */
  userAgent?: string;
};

/** The configured schemes and this browser's user agent. Client side only. */
export function appReturnSchemes(): AppReturnSchemes {
  return {
    ios: runtimeValue('APP_RETURN_SCHEME', process.env.NEXT_PUBLIC_APP_RETURN_SCHEME),
    android: runtimeValue(
      'APP_RETURN_SCHEME_ANDROID',
      process.env.NEXT_PUBLIC_APP_RETURN_SCHEME_ANDROID,
    ),
    userAgent: typeof navigator === 'undefined' ? undefined : navigator.userAgent,
  };
}

/** The scheme of the app waiting on this device, or undefined when there is none. */
export function schemeFor({ ios, android, userAgent }: AppReturnSchemes): string | undefined {
  // Android: only the Android app's scheme. Falling back to the iOS one there would hand the
  // buyer to a scheme no Android app answers, which is worse than staying on this page.
  if (userAgent && /\bAndroid\b/i.test(userAgent)) return android;
  return ios;
}

export function appReturnUrl(
  params: { get(name: string): string | null },
  kind: 'return' | 'cancel',
  scheme: string | undefined = schemeFor(appReturnSchemes()),
): string | null {
  if (params.get('via') !== 'app' || !scheme || !APP_SCHEMES.has(scheme)) return null;
  const booking = params.get('booking');
  if (!booking || !BOOKING_ID.test(booking)) return null;
  return `${scheme}://checkout/${kind}?booking=${encodeURIComponent(booking)}`;
}
