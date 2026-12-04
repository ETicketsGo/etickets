# Session renewal: reliability and security hardening (2026-11)

Follows the production investigation of `AUTH_TOKEN_REUSE_DETECTED` on 2026-11-26 (customer
signed out everywhere after a refresh reply was lost). Verdict there: a false positive caused by a
confirmed client defect, not a compromise.

This document covers what was changed, the threat model, the secure design for lost-reply
recovery (a proposal, not built), the token-storage proposal (not built), and the risks that
remain. Both proposals need owner approval before any work starts.

## 1. Confirmed defects and what changed

| #   | Defect                                                                                                                                                   | Where                                 | Fix (this change)                                                                                                                                                                                                                           |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | A lost refresh reply left the spent token in storage; presented later, it burned every session and raised a theft alert                                  | web-kit (all three web apps), Android | Write-ahead "renewal pending" time stored beside the token. Inside 6 s a prompt retry settles it (new pair, or `SUPERSEDED` = it was spent). After that the token is never presented again; only this device signs out, with a plain notice |
| D2  | No cross-tab coordination                                                                                                                                | web-kit                               | Web Lock `etg-auth-refresh` around every renewal; storage re-read after taking the lock; per-tab single flight kept as the fallback                                                                                                         |
| D3  | A tab that lost a race (or held a stale request) cleared the newer tokens another tab had saved                                                          | web-kit                               | Compare-and-clear: a tab clears only the refresh token it presented                                                                                                                                                                         |
| D4  | Both "become an organizer" flows (storefront page + email step, organizer `start`, Android) called `/auth/refresh` themselves, outside the single flight | web + Android                         | Removed `api.auth.refresh`; all go through `renewSession()`                                                                                                                                                                                 |
| D5  | Android signed the app out when a renewal merely had no answer (offline), despite the comment saying otherwise                                           | Android `api-client.ts`               | Only a server refusal ends the session; "no answer" keeps it                                                                                                                                                                                |
| D6  | One error for every refusal                                                                                                                              | API                                   | `details.reason`: `SUPERSEDED`, `REUSE_DETECTED`, `SESSION_ENDED`. Still 401 `INVALID_REFRESH_TOKEN`, so installed apps behave exactly as before                                                                                            |
| D7  | The 10 s concurrency allowance also covered a replacement that had already been rotated again, signed out or burned                                      | API `refuseSpentToken`                | Allowance now requires the replacement to be the live, untouched session; otherwise it is a replay (family burned, alert raised). The window was not extended                                                                               |
| D8  | Hidden (freezable) tabs started renewals, the likeliest way to lose a reply (a UPI app open over the payment page)                                       | web-kit                               | A hidden tab does not start a renewal; it renews when shown (queries refetch on focus)                                                                                                                                                      |
| D9  | A buyer signed out mid-checkout was sent to "My tickets" after signing in                                                                                | customer-web                          | Sign-in from a booking page returns to that booking page. Hold expiry and payment verification are unchanged (server-side)                                                                                                                  |

Not changed: rotation, the single conditional claim, family revocation on replay, expiry, the
`AUTH_TOKEN_REUSE_DETECTED` / `AUTH_REFRESH_SUPERSEDED` audits and alerts, admin MFA binding
inheritance on rotation, step-up, logout and sign-out-everywhere.

### Why 6 seconds

The server forgives a sibling presentation for 10 s after the rotation, measured on the server
clock from the claim. The client measures from before it sent the original request, which is no
later than the claim, so client-elapsed is never less than server-elapsed. The remaining 4 s
covers the retry's own transit. A retry that settles inside the window never burns anything.

### Why "do not present again" rather than "try and see"

After the window, an unanswered token is in one of two states: unspent (presenting it works) or
spent (presenting it ends every session the person has, on every device, and raises a theft
alert). The client cannot tell which. The owner's rule is "where secure recovery cannot be
guaranteed, require reauthentication". Signing in again on one device is the bounded cost; the
unbounded one is signing the person out everywhere and paging security. Every renewal is
triggered by a 401 received moments earlier, so the network was up just before; an outright
offline device never sends (and never marks) anything.

## 2. Threat model

Assets: refresh tokens (30-day sessions), access tokens (15 min), the theft signal.

| Actor / scenario                                                        | Before                                                       | After                                                                             |
| ----------------------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Honest browser, reply lost (incident)                                   | Family burned, alert, signed out everywhere                  | Retry settles in-window, or this device signs in again. No burn, no alert         |
| Honest browser, two tabs                                                | Server allowance; losing tab could clear the winner's tokens | One renewal across tabs; the loser adopts the winner's tokens                     |
| Thief with a copied refresh token, presents after the owner rotated     | Burn + alert                                                 | Unchanged                                                                         |
| Thief presents within 10 s of the owner, the owner's replacement live   | Refused, no burn                                             | Unchanged (accepted, see R2)                                                      |
| Thief rotates a stolen chain twice within 10 s, then the owner presents | Owner refused, no burn (thief kept the session)              | Burn + alert (D7)                                                                 |
| Attacker spoofs user agent or IP                                        | Not used for any decision                                    | Unchanged: no fingerprint is trusted anywhere                                     |
| Attacker presents a revoked, expired or signed-out token                | Refused / burn                                               | Unchanged; nothing is ever reactivated (tested)                                   |
| XSS on a web origin                                                     | Reads both tokens from `localStorage`                        | Unchanged (see R1, section 5)                                                     |
| Attacker probes the new `reason` field                                  | n/a                                                          | Learns only that a token they hold is spent; every refusal carries nothing usable |

## 3. Lost-reply recovery: secure design (proposal, not built)

The rejected idea was server-side recovery keyed on "replacement never used + same device
fingerprint". Fingerprints are claims, not proof (RFC 9700 §4.14 relies on rotation or sender
constraint, never on client hints), and an unused replacement is exactly what a thief who copied the
token before the owner's rotation also sees. A copy of the refresh token must never be enough.

**Proposal: sender-constrained refresh tokens with DPoP (RFC 9449), and recovery only with a
proof of possession.**

1. Each client generates a non-extractable key pair at sign-in:
   - web: WebCrypto ECDSA P-256 with `extractable: false`, stored as a `CryptoKey` in IndexedDB;
   - iOS: a Secure Enclave key (CryptoKit);
   - Android: an Android Keystore key, which needs a small native module because `expo-crypto`
     has no asymmetric keys.
2. Sign-in and every renewal carry a `DPoP` proof JWT (`htm`, `htu`, `iat`, `jti`, server nonce
   per RFC 9449 §8). The server stores the key thumbprint (`jkt`) on the token family. A refresh
   token presented without a valid proof for that thumbprint is refused (RFC 9449 §5: refresh
   tokens issued to public clients are bound to the DPoP key).
3. Recovery: a spent token, presented with a valid proof from the family's key, whose replacement
   was never used, within a bound (proposed 24 h, once per token, rate limited) revokes the unused
   replacement and issues a fresh pair to the same key. Audit `AUTH_REFRESH_RECOVERED` with its own
   alert class (informational).
4. Everything else is unchanged: a spent token without a valid proof, or after its replacement was
   used, is a replay. Family burned, alert raised.

Why this is safe: a copied refresh token is useless without the private key, which cannot leave
the device. A script running inside the page could use the key while it runs, but it can already
act as the user then. Recovery gives it nothing new and nothing it can take away.

Cost and rollout:

- API: a `jkt` column on `RefreshToken`, proof verification (`jose`), a nonce endpoint and jti
  replay cache in Redis.
- Clients: the three web apps (shared web-kit), Android (native module + new build), iOS.
- Old clients keep working unbound until a cut-over date.
- Estimate: 2-3 focused PRs plus mobile releases.

Also evaluated and rejected:

- **A client idempotency key** (`Idempotency-Key` replayed with the spent token). It is stored
  beside the token, so whoever copies one copies both. It is an unconditional grace in disguise.
  Kept in memory only, it does not survive the frozen or discarded tab of the incident.
- **Server-stored plaintext replacements for re-delivery.** That means storing usable credentials
  at rest, which is forbidden.
- **Extending the 10 s window.** It widens the theft blind spot (R2) for every user.

## 4. Additional review

- **Browser `localStorage` exposure (R1).**
  - Both tokens are readable by any script on the storefront, organizer and admin origins.
  - None of the three has a `script-src` Content-Security-Policy, only `frame-ancestors`.
  - Third-party scripts run on these origins: Razorpay, Stripe, Turnstile.
  - Cheapest mitigation, independent of any migration: a `script-src` allowlist, report-only
    first, then enforced.
- **HttpOnly cookies / backend-for-frontend (proposal).**
  - The refresh token moves into a `Secure; HttpOnly; SameSite=Strict` cookie, set by each web
    app's own origin through a Next.js route handler that talks to the API server-to-server. The
    access token lives in memory only.
  - CSRF protection: SameSite=Strict, an Origin check, and a required custom header on the renew
    route, which forces a CORS preflight.
  - Existing sessions migrate with a one-time exchange from `localStorage` on first load.
  - QA and UAT run on `*.up.railway.app`, which is a public suffix, so they need their own
    custom domains for cookies to work.
  - Scope: the three web apps plus the API. This needs owner approval and is not started.
- **Android.**
  - `expo-secure-store` with default options: Keystore-encrypted, never in AsyncStorage, and the
    web preview uses memory only.
  - A restored backup cannot decrypt its entries. `get()` fails closed to "signed out", which is
    correct.
  - Optional hardening: exclude the secure-store file from Android Auto Backup.
- **iOS.** The Keychain uses `AfterFirstUnlockThisDeviceOnly` with `Synchronizable=false`
  (TokenStore.swift): device-only and never synced to iCloud. That is correct.
- **Admin MFA and privileged sessions.**
  - A rotation still inherits exactly the session's MFA binding and original verification time,
    so a renewal cannot mint new freshness.
  - Step-up is unchanged.
  - The admin console uses the same web-kit renewal, and the API auth suite passes, including
    the admin MFA HTTP tests.
- **Alert classification.**
  - `AUTH_TOKEN_REUSE_DETECTED` is never suppressed. It gains `withinGraceWindow` (true for D7
    replays inside the window).
  - With D1-D3 fixed, honest browsers should no longer produce it, so a remaining alert deserves
    more attention than before.
  - `AUTH_REFRESH_SUPERSEDED` stays informational.

## 5. Remaining risks

- **R1. Tokens in `localStorage` on the web apps.** Any XSS takes the session. Mitigations are
  above: a CSP allowlist now, and the BFF/cookie proposal.
- **R2. The 10 s allowance blind spot.**
  - A thief presenting within 10 s of the owner's rotation is refused but triggers no alert.
  - If the thief wins the race, the owner's device is signed out with the "connection problem"
    notice while the thief keeps a session until its next refresh collides. Narrow (it needs a
    copied token and a race inside 10 s), and unchanged by this work.
  - DPoP removes it.
- **R3. One extra sign-in after an unresolvable lost reply.** That device signs in again instead
  of nothing happening. It only follows a 401 and a network failure inside the same few seconds.
- **R4. The iOS app** (not shipped, not built in CI, no Mac here) still has the D1 pattern.
  - `AuthSession.performRefresh` keeps the token on any non-401 failure.
  - Needed before release: the same pending-time rule in `AuthSession` (UserDefaults or Keychain
    time stamp; retry inside 6 s; otherwise `store.clear()` + `.expired` with the notice) and
    `refreshAfterUnauthorized` handling `SUPERSEDED`.
  - Its single flight and "another request already refreshed" check already match D2.
- **R5. Installed Android builds up to vc9 keep the old behaviour.** They ignore `reason` and still
  have the lost-reply pattern, until the next build ships. The server change is fully compatible
  with them.

## 6. Verification

- **API, unit** (`auth.service.spec.ts`): 8 new tests covering the reasons, a sibling inside the
  window, a replay after it, a replacement already rotated or signed out inside the window, a
  thief and the owner racing, a matching fingerprint buying nothing, `SESSION_ENDED` cases, and no
  revival after a burn.
- **API, real Postgres over HTTP** (`refresh-rotation.http.integration-postgres.spec.ts`):
  - tokens hashed at rest;
  - a two-request race giving exactly one session plus `SUPERSEDED`;
  - the lost reply after the window burning every device whatever user agent it claims, with
    nothing revoked reactivated and sign-in working again;
  - a rotated-again replacement treated as a replay;
  - sign-out and unknown tokens.
- **web-kit** (`session-renewal.test.ts`), against a stand-in with the server's rules: one renewal
  for concurrent 401s; adopting a sibling's tokens; the lost reply (no alert, local sign-out,
  notice); a reload long after (nothing sent); no answer for the whole window (kept, then not
  presented); a losing tab not clearing; a genuine replay still alerting; hidden tab; offline;
  5xx retry; 429; no Web Locks; `renewSession`; sign-out.
- **Android** (`api-client-renewal.test.ts`): the same cases for the app, including that a dropped
  connection no longer signs out.
- **Full suites:**
  - API auth (39 suites, 448 tests);
  - web-kit 748;
  - customer-web 716, organizer-web 1134 and admin-web 357;
  - Android 313.
