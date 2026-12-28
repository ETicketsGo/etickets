import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cspReportOnlyHeader } from '@eticketsgo/web-kit/csp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Report-only CSP, only in builds with CSP_REPORT_ONLY=on (packages/web-kit/csp.mjs).
const CSP_REPORT_ONLY = cspReportOnlyHeader({ app: 'organizer-web' });

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  /*
    Build output directory, overridable.

    `output: 'standalone'` means a locally RUNNING server holds `.next/standalone` open, and
    on Windows an open file makes the whole directory undeletable — so a verification build
    cannot run while the app is being served from the same tree, and fails with "Device or
    resource busy" rather than anything that names the cause. `NEXT_DIST_DIR` lets a check
    build somewhere else and leaves the running server's output alone. Unset everywhere
    else, so deployments are unchanged.
  */
  distDir: process.env.NEXT_DIST_DIR || '.next',
  // Emit a self-contained server bundle (.next/standalone) for slim runtime images.
  output: 'standalone',
  // Trace files from the monorepo root so workspace deps are bundled correctly.
  outputFileTracingRoot: path.join(__dirname, '../../'),
  transpilePackages: [
    '@eticketsgo/design-tokens',
    '@eticketsgo/shared-types',
    '@eticketsgo/validation',
    '@eticketsgo/web-kit',
  ],
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'self'" },
          ...(CSP_REPORT_ONLY ? [CSP_REPORT_ONLY] : []),
        ],
      },
    ];
  },
};

/*
  Source-map upload to Sentry happens ONLY when SENTRY_AUTH_TOKEN is present in the build. Without
  it (every build today) Sentry's build plugin is not even loaded, so a build needs no Sentry
  account and cannot fail on one. Error reporting itself is separate and DSN-gated:
  instrumentation.ts and instrumentation-client.ts. Setup: docs/go-live/SENTRY.md.
*/
const config = nextConfig;
export default process.env.SENTRY_AUTH_TOKEN
  ? (await import('@sentry/nextjs')).withSentryConfig(config, {
      org: process.env.SENTRY_ORG || 'eticketsgo',
      project: process.env.SENTRY_PROJECT || 'organizer-web',
      authToken: process.env.SENTRY_AUTH_TOKEN,
      silent: true,
      telemetry: false,
      widenClientFileUpload: true,
      sourcemaps: { deleteSourcemapsAfterUpload: true },
    })
  : config;
