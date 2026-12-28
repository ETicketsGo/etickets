import * as Sentry from '@sentry/react-native';
import { env, isProd } from './env';
import { scrubMobileBreadcrumb, scrubMobileEvent } from './sentry-scrub';

/**
 * Initialise Sentry once at app start. No-ops when no DSN is configured (dev), so
 * the app runs cleanly without an account. Sampling is conservative in production.
 * Token/OTP/header scrubbing reuses the shared, unit-tested `redactSecretKeys`
 * (see sentry-scrub.ts, which adds free-text redaction).
 */
export function initSentry() {
  if (!env.sentryDsn) return;
  Sentry.init({
    dsn: env.sentryDsn,
    environment: env.env,
    // Low sample: performance data is a cost, crashes are always sent.
    tracesSampleRate: isProd ? 0.05 : 0.2,
    enabled: !!env.sentryDsn,
    // Defence in depth: tokens/OTPs/passwords/auth headers never leave the device.
    // Personal data stays off crash reports: only the account id is kept, never an email,
    // a name or an IP address (sendDefaultPii is off as well).
    sendDefaultPii: false,
    beforeSend: (event) => scrubMobileEvent(event),
    // Performance events carry request paths in their names and spans.
    beforeSendTransaction: (event) => scrubMobileEvent(event),
    beforeBreadcrumb: (crumb) => scrubMobileBreadcrumb(crumb),
  });
}

export { Sentry };
