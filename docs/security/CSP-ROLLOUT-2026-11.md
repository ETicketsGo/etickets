# Content-Security-Policy rollout (2026-11)

**Why.** Session tokens on the web live in `localStorage`
(see [AUTH-SESSION-RENEWAL-2026-11.md](AUTH-SESSION-RENEWAL-2026-11.md)). Any script running on our
origins can read them, and until now no app sent a `script-src` policy. The only CSP was
`frame-ancestors`. CSP is the cheapest control on both halves of token theft: which scripts may run,
and where data may be sent (`connect-src`, `img-src`, `form-action`).

**Phase 1 (this change): REPORT-ONLY, QA only.**

- `Content-Security-Policy-Report-Only` is added beside the existing enforced `frame-ancestors` header.
- Browsers block nothing and report to `/api/csp-report` on the same origin.
- It is switched by `CSP_REPORT_ONLY=on` at **build** time, because Next bakes `headers()` into the
  build. Production builds carry nothing new until the owner approves.

## Inventory (what the policy must allow)

| Source                                                                                                                                                                    | Used by                                                           | Directive                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Same-origin Next.js chunks, `/runtime-config.js`                                                                                                                          | all                                                               | `script-src 'self'`                                                                                                                                                                        |
| Next.js hydration data (inline `self.__next_f.push`)                                                                                                                      | all                                                               | `script-src 'unsafe-inline'` (phase 2 removes it)                                                                                                                                          |
| Theme set before paint (inline `workspaceThemeScript`)                                                                                                                    | organizer, admin                                                  | same                                                                                                                                                                                       |
| JSON-LD (`application/ld+json`)                                                                                                                                           | storefront                                                        | a data block, never executed; CSP does not block it                                                                                                                                        |
| Razorpay Checkout `checkout.razorpay.com` (script); `api.razorpay.com` (iframe, form post, XHR); `lumberjack.razorpay.com` (telemetry); `cdn.razorpay.com` (logos)        | storefront, organizer counter                                     | script/frame/connect/form/img                                                                                                                                                              |
| Cloudflare Turnstile `challenges.cloudflare.com`                                                                                                                          | all (sign-in, sign-up, guest checkout when the human check is on) | script/frame/connect                                                                                                                                                                       |
| Stripe Checkout                                                                                                                                                           | storefront                                                        | **full-page redirect** to `checkout.stripe.com`; nothing of Stripe's runs on our pages                                                                                                     |
| API origin (`NEXT_PUBLIC_API_URL` / `API_URL`)                                                                                                                            | all: XHR and event/organizer images                               | connect/img                                                                                                                                                                                |
| Public image bucket (the API's `R2_PUBLIC_BASE_URL`, e.g. `pub-*.r2.dev`): event posters, organizer logos and covers. Found by the QA crawl, missed by the code inventory | storefront, organizer                                             | `img-src`: exact origin from `CSP_IMG_ORIGINS` at build; falls back to `https://*.r2.dev` for report-only only (anyone can create an r2.dev bucket, so enforcement needs the exact origin) |
| Service worker `/sw.js`                                                                                                                                                   | storefront                                                        | `worker-src 'self'`                                                                                                                                                                        |
| Camera check-in: `jsqr` (pure JS), `getUserMedia`                                                                                                                         | organizer                                                         | nothing extra (no wasm, no eval)                                                                                                                                                           |
| Google Maps                                                                                                                                                               | storefront, organizer                                             | **links only** (`<a href>`), no embed or script                                                                                                                                            |
| Browser Sentry / analytics                                                                                                                                                | none                                                              | not present                                                                                                                                                                                |

`'unsafe-eval'` is not allowed: nothing we ship needs it in a production build. A report naming
`eval` would be new information, to investigate rather than allow.

## The report endpoint and what it keeps

`POST /api/csp-report` exists in each app and is built from the shared
`packages/web-kit/csp-report-route.mjs`:

- Public (browsers send reports without credentials). It reads at most 16 KB, logs at most 300
  records per minute per instance, and always answers 204.
- It logs one line per violation: `[csp-report] {app, directive, blocked, page, source, line, column, disposition}`.
- Every URL is cut to origin + path, with query string, fragment and id- or token-like path segments
  replaced by `:id`. This covers guest booking links, share, invitation and unsubscribe tokens, and
  booking ids.
- Non-web schemes are reported by name only (`javascript:`), and `script-sample`, `referrer` and
  `original-policy` are dropped.
- Unit tests prove that no token, email or query value survives.

## Phases

1. **Report-only on QA**
   - **Done:** QA certification.
   - **Next:** owner approval to add `CSP_REPORT_ONLY=on` to the production web services, at least
     one week of production reports, then add any legitimate third party found.
2. **Remove `'unsafe-inline'` from `script-src`.** Options reviewed:
   - **Nonces.** Next.js applies a per-request nonce from middleware to its own scripts. The cost:
     every page becomes dynamically rendered (no static or ISR HTML), which conflicts with the
     storefront's static pages and LCP work. Measure on QA before choosing.
   - **Hashes.** The two inline scripts we own (theme, runtime config) can be hashed. Next's
     streamed hydration chunks cannot (their content varies per page), so hashes alone are not enough.
   - **`'strict-dynamic'` + nonce** is the end state recommended by CSP Level 3.
3. **Enforce.** Switch the header name to `Content-Security-Policy`, app by app: admin first (no
   payments, smallest surface), then organizer, then storefront. A rollback is a single variable.
4. **Tighten `connect-src` per environment.** Once QA and UAT have custom API domains, drop the
   `*.up.railway.app` fallback, which anyone can host on.

## Enforcement criteria (owner decision)

- 7 days of production report-only with no unexplained `script-src` or `connect-src` reports.
- A Razorpay test payment, a Stripe test checkout and a Turnstile challenge all pass on QA with the
  enforced policy.
- The phase 2 decision (nonce vs. hash) has been made and measured.
