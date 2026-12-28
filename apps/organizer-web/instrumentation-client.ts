import * as Sentry from '@sentry/nextjs';
import { runtimeValue } from '@eticketsgo/web-kit/runtime-config';
import { buildSentryOptions } from '@eticketsgo/web-kit/sentry-config';

/*
  Browser error reporting (OPS-01). The DSN and release are read from the page's runtime
  configuration (/runtime-config.js), so one image serves QA, UAT and production; the literal
  process.env reads are the build-time fallback. No DSN means no init and no network.
  No session replay, 5% traces, every event scrubbed (packages/web-kit/sentry-config.mjs).
*/
const options = buildSentryOptions({
  app: 'organizer-web',
  side: 'client',
  dsn: runtimeValue('SENTRY_DSN', process.env.NEXT_PUBLIC_SENTRY_DSN),
  environment: runtimeValue('APP_ENV', process.env.NEXT_PUBLIC_APP_ENV),
  release: runtimeValue('SENTRY_RELEASE', process.env.NEXT_PUBLIC_SENTRY_RELEASE),
});

if (options) Sentry.init(options);

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
