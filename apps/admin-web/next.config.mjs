import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cspReportOnlyHeader } from '@eticketsgo/web-kit/csp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Report-only CSP, only in builds with CSP_REPORT_ONLY=on (packages/web-kit/csp.mjs).
const CSP_REPORT_ONLY = cspReportOnlyHeader({ app: 'admin-web' });

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  /*
    Overridable build output. `output: 'standalone'` means a locally running server holds
    `.next/standalone` open, and on Windows that makes the directory undeletable — so a
    verification build cannot run while the app is being served from the same tree. Unset
    everywhere except a local check build, so deployments are unchanged.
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
    // Admin serves privileged sessions — deny framing entirely (clickjacking).
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          ...(CSP_REPORT_ONLY ? [CSP_REPORT_ONLY] : []),
          // Never in search results (with app/robots.ts and the layout's robots metadata).
          // Not a security control: the access gate in middleware.ts is.
          { key: 'X-Robots-Tag', value: 'noindex, nofollow, noarchive' },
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
      project: process.env.SENTRY_PROJECT || 'admin-web',
      authToken: process.env.SENTRY_AUTH_TOKEN,
      silent: true,
      telemetry: false,
      widenClientFileUpload: true,
      sourcemaps: { deleteSourcemapsAfterUpload: true },
    })
  : config;
