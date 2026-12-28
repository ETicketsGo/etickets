import * as Sentry from '@sentry/nextjs';
import { serverSentryOptions } from '@eticketsgo/web-kit/sentry-config';

/*
  Server and edge error reporting (OPS-01). A complete no-op unless SENTRY_DSN (or
  NEXT_PUBLIC_SENTRY_DSN) is set on the service: no DSN, no init, no network. One scrub for
  every event: packages/web-kit/sentry-config.mjs. Setup: docs/go-live/SENTRY.md.
*/
export function register() {
  const options = serverSentryOptions('organizer-web', process.env);
  if (options) Sentry.init(options);
}

// Errors thrown while rendering a request. Safe without init: the SDK drops it when disabled.
export const onRequestError = Sentry.captureRequestError;
