# Authentication architecture: phased proposal (2026-11)

**Status: DESIGN ONLY. Nothing here is built.** Each phase needs owner approval.

This builds on [AUTH-SESSION-RENEWAL-2026-11.md](AUTH-SESSION-RENEWAL-2026-11.md) (renewal
hardening, released 2026-11-27) and [CSP-ROLLOUT-2026-11.md](CSP-ROLLOUT-2026-11.md).

## Where we are

| Client                                       | Refresh token kept in       | Access token   | Exposure                                                                       |
| -------------------------------------------- | --------------------------- | -------------- | ------------------------------------------------------------------------------ |
| Storefront, organizer console, admin console | `localStorage`              | `localStorage` | Any script on the origin can read both (XSS, a compromised third-party script) |
| Android (Expo)                               | Keystore-backed SecureStore | same           | Device compromise only                                                         |
| iOS (native, not shipped)                    | Keychain, this device only  | same           | Device compromise only                                                         |

The server already does a lot:

- rotation with a single conditional claim;
- replay detection that ends every session;
- refresh tokens hashed at rest;
- MFA binding carried on rotation;
- refusal reasons.

**The weakest link is browser token storage.** The target is that no long-lived credential is ever
readable by JavaScript, and that a copied token is useless off the device that holds it.

## Phase A: domains first (prerequisite for cookies)

Cookies work per host, and a cookie sent to the API from a page is only first-party when both share
a registrable domain.

| Environment | Storefront           | Organizer                     | Admin                     | API                     | State                                               |
| ----------- | -------------------- | ----------------------------- | ------------------------- | ----------------------- | --------------------------------------------------- |
| Production  | `www.eticketsgo.com` | `organizer.eticketsgo.com`    | `admin.eticketsgo.com`    | `api.eticketsgo.com`    | Ready                                               |
| QA          | `qa.eticketsgo.com`  | `organizer-qa.eticketsgo.com` | `admin-qa.eticketsgo.com` | `api-qa.eticketsgo.com` | Only `qa.` is live; three CNAMEs missing at GoDaddy |
| UAT         | `uat.eticketsgo.com` | `organizer-uat.`              | `admin-uat.`              | `api-uat.`              | To create                                           |

- `*.up.railway.app` is on the Public Suffix List: every Railway service is its own "site". QA and
  UAT therefore **cannot** certify cookie authentication on generated hosts. The custom domains
  above are a hard prerequisite. They also let CSP drop its `*.up.railway.app` fallback.
- **Country isolation.** One registrable domain serves every country today, and that is fine:
  sessions are per host, never per country. **Never set `Domain=`.** Use host-only `__Host-` cookies
  so the storefront's session can never be read by the organizer or admin hosts, nor by a future
  country site.
- If a country site gets its own domain later (for example `eticketsgo.in`), it is a separate site
  with its own sessions. Signing in there is a separate sign-in, unless an explicit handoff is
  designed, like the existing organizer-console handoff codes.

**Effort:** DNS and Railway domains, plus CORS and variables. About half a day, no code.

## Phase B: backend-for-frontend (BFF) with HttpOnly cookies

Each web app gets server routes on its **own origin** (Next.js route handlers under `/bff/auth/*`).
The browser never sees a refresh token again.

- **Refresh token:** cookie `__Host-etg_rt`, with `Secure; HttpOnly; SameSite=Strict; Path=/bff/auth`.
  It reaches only the renewal and sign-out routes.
- **Access token, two options:**
  - **B1, token-mediating.** The BFF returns the 15-minute access token to the page, which holds it
    **in memory only**. API calls go directly to the API as today. Simple, keeps the current API
    surface. Residual: an XSS can use the access token while it is running. It cannot steal the
    refresh token, so the window is minutes, not 30 days.
  - **B2, full proxy.** All API calls go through the BFF, and the access token stays server-side in
    an encrypted cookie. JavaScript holds no credential at all. Cost: every API call gains a hop and
    the BFF becomes a scaling point.
  - **Recommendation:** B2 for the **admin console first** (highest privilege, low traffic), then B1
    for the organizer console and storefront. Revisit B2 for the storefront after measuring.
- **Renewal** happens only in the BFF, which keeps the lost-reply rules on the server side. A lost
  reply between BFF and API is far less likely than on a phone, and the BFF can retry inside the
  window.
- **Client IP and rate limits.** The BFF calls the API server-to-server, so it must forward the
  visitor's address using the existing internal-key mechanism (`INTERNAL_API_KEY` and
  `clientIpTracker`). Otherwise every visitor shares one throttle.
- **Server rendering gains a real session.** The `etg_session` "somebody is signed in" hint cookie
  can be retired.

### CSRF protection

Cookie authentication brings back CSRF. The defences, layered:

1. `SameSite=Strict` on the session cookie.
2. Every state-changing BFF route requires `Origin` (or `Sec-Fetch-Site: same-origin`) to equal its
   own origin, and refuses otherwise.
3. A required custom header (`X-ETG-Request: 1`). A cross-site form cannot set it, and a
   cross-origin `fetch` would need a preflight that the BFF never approves.
4. No CORS on `/bff/*` at all.

A synchronizer token is unnecessary with 2 and 3, but is cheap to add for the admin console.

### Migration of existing sessions (no forced sign-out)

1. The new bundle ships with the BFF. On first load, if `localStorage` has `etg_refresh` and there is
   no cookie session yet, the page `POST`s it once to `/bff/auth/adopt`.
2. The BFF renews it immediately (one rotation, under the existing rules), sets the cookie, and the
   page deletes `localStorage`.
3. A token that is already spent follows the lost-reply rules: this device signs in again, with no
   theft alert.
4. Old tabs still running the previous bundle keep working until reloaded: the API still accepts
   bearer tokens.
5. **Rollback** is a variable that turns the BFF off per app. Cookie sessions cannot be handed back
   to `localStorage`, so a rollback signs those visitors out once. That is acceptable, and stated.

**Effort:** 2-3 focused PRs (shared BFF kit, admin console B2, then storefront and organizer
console B1), plus QA and UAT certification on the custom domains.

## Phase C: sender-constrained tokens with DPoP (RFC 9449)

Rotation detects theft; DPoP prevents a stolen token from working at all.

- **Keys.** Each client holds a non-extractable private key: the Android Keystore (needs a small
  native module), the iOS Secure Enclave (CryptoKit), or WebCrypto with `extractable: false` held by
  the BFF, or by the page under B1.
- **Proofs.** Every token request and refresh carries a `DPoP` proof JWT (`htm`, `htu`, `iat`, `jti`,
  server `nonce`). The API stores the key thumbprint (`jkt`) on the session family, and refuses a
  refresh without a valid proof for it (RFC 9449 section 5). Replays are blocked by a `jti` cache in
  Redis.
- **Secure lost-reply recovery.** This is the part the current release deliberately left out. A
  spent token presented with a valid proof from the family's key, whose replacement was never used,
  within 24 hours and once per token, may be re-issued. Only the device holding the key can do it, so
  a copied token gains nothing. It is audited as `AUTH_REFRESH_RECOVERED`, an informational alert
  class.
- **Compatibility.** The API accepts unbound (today's) and bound sessions side by side. New app
  versions bind at sign-in. The minimum supported app version is raised only after adoption is
  measured. Installed builds up to vc10 keep working unbound until then.

**Effort:** API (a `jkt` column, proof verification, nonce endpoint, Redis `jti`), plus Android
native module and release, iOS, and the web BFF. 3-4 PRs plus two mobile releases.

## Order, gates and what does not change

1. Phase A (domains). Then the CSP phases run in parallel with B.
2. Phase B on admin, then organizer console, then storefront. Each is certified on QA and UAT
   custom domains, rolled out one app at a time, and has a rollback variable.
3. Phase C after B, mobile first. Mobile has no cookie option, and DPoP is its strongest upgrade.

Throughout every phase:

- rotation, replay detection (ending every session), the reuse alerts and MFA binding stay exactly
  as they are;
- no fingerprint or IP is ever proof of ownership;
- no plaintext refresh token is stored server-side;
- a revoked, expired or signed-out session is never reactivated.

## Decisions for the owner

1. Approve Phase A (DNS records for QA and UAT).
2. Choose B1 or B2 per app (recommended: B2 for the admin console, B1 elsewhere).
3. Approve Phase C sequencing after B, and the Android native-module dependency.
