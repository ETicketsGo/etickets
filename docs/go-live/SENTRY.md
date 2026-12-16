# Sentry setup (OPS-01, OPS-02, MOB-08)

All six code paths are in place and do nothing until a DSN is set. This page is the owner's checklist.
No variable below is set today, so error reporting is off everywhere.

## 1. Sentry account

- One Sentry organization (slug `eticketsgo`; the free Developer plan is enough to start).
- One project per app, so errors and alerts stay separate:

| Project           | Platform     | Feeds from                      |
| ----------------- | ------------ | ------------------------------- |
| `api`             | Node.js      | Railway service `api`           |
| `worker`          | Node.js      | Railway service `worker`        |
| `customer-web`    | Next.js      | Railway service `customer-web`  |
| `organizer-web`   | Next.js      | Railway service `organizer-web` |
| `admin-web`       | Next.js      | Railway service `admin-web`     |
| `customer-mobile` | React Native | The Android app (EAS)           |

The api and worker may share one project (events carry a `service` tag); separate is cleaner.

## 2. One DSN or one per environment?

Recommend: ONE DSN per project, shared by QA, UAT and PROD. Every event carries an `environment`
tag (`qa`, `uat`, `production`) from `APP_ENV`, and Sentry filters and alerts by it. Set the alert
rules to production only so QA test noise never pages anyone. Separate projects per environment
only multiply the setup and the free-plan quota is per organization anyway.

## 3. Variables per Railway service (set on each environment: QA, UAT, PROD)

| Service                                | Variable                          | Value                                                                         |
| -------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------- |
| api, worker                            | `SENTRY_DSN`                      | that project's DSN                                                            |
| api, worker                            | `SENTRY_ENVIRONMENT`              | optional; defaults to `APP_ENV` (`qa`, `uat`, `production`)                   |
| api, worker                            | `SENTRY_TRACES_SAMPLE_RATE`       | optional, default 0                                                           |
| customer-web, organizer-web, admin-web | `NEXT_PUBLIC_SENTRY_DSN`          | that project's DSN (read by the server AND served to the browser at run time) |
| web apps                               | `APP_ENV` / `NEXT_PUBLIC_APP_ENV` | already set; becomes the `environment` tag (blank = production)               |
| web apps                               | `SENTRY_ENVIRONMENT`              | optional override                                                             |
| web apps                               | `SENTRY_TRACES_SAMPLE_RATE`       | optional, default 0.05                                                        |

Notes:

- The release is the commit the image was built from (`GIT_SHA`, already baked in by the
  build-images workflow). Nothing to set.
- The web DSN is read at RUN time (`/runtime-config.js`), so the same image works in every
  environment. Changing the variable needs a redeploy of that service, not a rebuild.
- A DSN is public by design (it can only send events), but treat the per-project quota as shared.
- Changing a variable on a Railway service redeploys it; follow the project's usual release steps.

## 4. Mobile (EAS)

- `EXPO_PUBLIC_SENTRY_DSN` in the EAS `production` environment (project `customer-mobile`).
- Optional, to upload readable stack traces: `SENTRY_AUTH_TOKEN` as an EAS secret (plus
  `SENTRY_ORG` / `SENTRY_PROJECT` if they differ from `eticketsgo` / `customer-mobile`).
  `scripts/release-preflight.mjs` reports whether each is set.

## 5. Source maps for the web apps (optional)

Source maps upload only when `SENTRY_AUTH_TOKEN` is present in the web image BUILD (a build secret,
never a runtime variable). Without it the build does not load Sentry's build plugin at all, so a
build never needs an account. Optional `SENTRY_ORG` (default `eticketsgo`) and `SENTRY_PROJECT`
(default the app name). Uploaded maps are deleted from the image afterwards. Skip this until
readable stack traces are wanted.

## 6. What is guaranteed

- No DSN: no SDK init, no network call, no build difference.
- `sendDefaultPii` off; no session replay anywhere; traces sampled at 5% (web, mobile production)
  or 0 (api/worker unless raised).
- Every event, transaction and breadcrumb is scrubbed before it leaves the process: auth headers,
  cookies, request bodies and query strings, user identity, emails, phone numbers, OTPs, card and
  UPI details, bearer/JWT tokens, and id-like path segments (guest links, share links, QR tokens).
  Code: `apps/api/src/observability/sentry.ts` (api, worker),
  `packages/web-kit/sentry-config.mjs` (web), `apps/customer-mobile/src/services/sentry-scrub.ts`.
- CSP: when a build has a DSN and the report-only CSP is on, the DSN's ingest host is added to
  `connect-src`. With no DSN the policy is unchanged. Because the web DSN is a run-time value,
  before the CSP is ENFORCED make sure the build sees `NEXT_PUBLIC_SENTRY_DSN` too (see
  `docs/security/CSP-ROLLOUT-2026-11.md`).

## 7. Prove it after setting a DSN

1. Redeploy the service; the first event can be a deliberate test error on QA only.
2. In Sentry, check the event: environment `qa`, release = the deployed commit, no cookies,
   headers, emails or query strings.
3. Tick the matrix rows OPS-01, OPS-02, MOB-08 to Done with the Sentry screenshot as evidence.
