# QA and security certification: ETicketsGo Android 1.0.0 (versionCode 13)

Status on 2026-12-05. **This is not a full certification.** Two parts are still open:

- the website and API part of the Stripe return has not been checked on QA (QA cannot be
  deployed, section 5);
- vc13 has not been run on a physical phone (the moto g31 was not connected).

Everything else below was run.

## 1. Verdict

| Track                       | Decision  | Why                                                                                                                                                                                                                                                                                                                      |
| --------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Internal testing (vc13)** | **GO**    | Signed, verified, production-configured bundle from a CI-green main. Its manifest, permissions and native libraries match vc12 except for the version code. Every functional check passed on Android 15 and 16 emulators. Internal testing is where the physical-phone run in section 6 belongs. vc12 remains a fallback |
| **Production submission**   | **NO-GO** | See section 7                                                                                                                                                                                                                                                                                                            |

## 2. Static and build checks

| Check                        | Result                                                                                                                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source                       | main 333552cb: PRs 719, 720, 721, 722, 723 and 724 on top of vc12's 312c9190                                                                                               |
| CI on main 333552cb          | Full `CI` run 47586539611 (lint, typecheck, unit, integration, e2e, migration drift): success. `Mobile CI` run 47586015791: success                                        |
| PRs 722/723/724 before merge | All required checks green, mergeable, only the intended files changed                                                                                                      |
| Version assignment           | EAS remote versioning, auto-increment 12 to 13. EAS build e73abd68, production profile                                                                                     |
| AAB manifest (bundletool)    | com.eticketsgo.customer, 1.0.0 (13), min 24 / target 36 / compile 36. **Identical to vc12 except `versionCode`** (full diff)                                               |
| Signature                    | `jarsigner -verify`: jar verified. Upload certificate SHA-256 86:D8:AE:AD:...:D5:E3:2A, SHA-1 F0:BD:24:C3:...:9A:60:8C (unchanged since vc3)                               |
| 16 KB page size              | `PAGE_ALIGNMENT_16K`. 104 native libraries (26 per ABI). Every 64-bit library has LOAD alignment of at least 16 KB. Universal APK `zipalign -c -P 16 4`: OK                |
| Release hygiene              | Not debuggable, no cleartext flag, no dev launcher or dev menu. No keystore, source map, google-services or .env file                                                      |
| Embedded configuration       | env production, API `https://api.eticketsgo.com/api`, web host `www.eticketsgo.com`, Sentry off, push off                                                                  |
| JavaScript bundle scan       | No QA or UAT host. No Razorpay, Stripe or webhook key. No private key. The same three `localhost` development fallbacks as vc12 (overridden by the embedded configuration) |
| Fixes present in the bundle  | "Nothing on sale in" (PR 719), `returnTo` (PR 723), "Still setting up your payment" and `PAYMENT_SETUP_UNCONFIRMED`. "You have not been charged" is absent                 |
| App Links on the device      | Domain verification state for www.eticketsgo.com is "not verified" (1024), as expected: `assetlinks.json` returns 404 until `ANDROID_APP_LINKS` is set                     |
| App tests                    | Part of `Mobile CI` on main (Jest, `typecheck:mobile`, eslint): success                                                                                                    |

## 3. Functional checks (emulators)

**Devices.** Android 16 emulator (API 36) and Android 15 emulator (API 35), Pixel images,
1080 x 2400.

**Builds.**

- **A:** the vc13 AAB as a universal APK, re-signed with a local debug key, against the
  production API.
- **B:** the QA build of the same commit (EAS 0c1e4deb, main 333552cb), against QA.
- **C:** EAS QA builds of PR 723 (17108eb9, 7cc30b34). Their app code is in main 333552cb.

| Area                                                                                           | Build | Device    | Result                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------- | ----- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Launch against production; Home with no city in the US                                         | A     | 15 and 16 | **PASS.** "Nothing on sale in the US yet. Try another city from the button at the top." (D5 fixed)                                                                                                                                                                                          |
| City picker, Hyderabad, Crochet Social, ticket choice, guest checkout                          | A     | 15        | **PASS.** Rs 249 + Rs 4.98 = Rs 253.98, the same as production's own quote. A guest sees "Sign in to continue"                                                                                                                                                                              |
| Discount code with the keyboard open (D3)                                                      | A     | 15        | **PASS.** The field and "Apply code" stay above the keyboard                                                                                                                                                                                                                                |
| Email sign-in                                                                                  | B     | 15        | **PASS**                                                                                                                                                                                                                                                                                    |
| Session kept for hours (renewal)                                                               | B     | 16        | **PASS.** Still signed in since the afternoon                                                                                                                                                                                                                                               |
| Razorpay payment, test mode (netbanking)                                                       | B     | 16        | **PASS.** ETG-IND-2026-000178, Rs 728.28, TKT-8339CD2097CE, Confirmed                                                                                                                                                                                                                       |
| Stripe payment, sandbox card 4242                                                              | B     | 16        | **PASS.** ETG-USA-2026-000049, $5.60, TKT-7AD1330A9832, Confirmed. QA still runs the old website, so the buyer closed the page, as in vc12. The Stripe page still names "ETicketsGo booking <id>" on QA (PR 722 is not deployed there)                                                      |
| Stripe return to the app (warm, cold, repeated, signed out, other account, cancel, background) | C     | 16        | **PASS**, 14 cases. See `11-BUILD-13-STATUS.md`, section 4                                                                                                                                                                                                                                  |
| Refund request                                                                                 | B     | 16        | **PASS.** "Requested, waiting for the organizer"                                                                                                                                                                                                                                            |
| Free booking, then Cancel tickets                                                              | B     | 16        | **PASS.** TKT-23E601665DF2, then Cancelled, ETG-IND-2026-000179                                                                                                                                                                                                                             |
| Release an unpaid hold (D1 wording)                                                            | B     | 16        | **PASS.** "Release these tickets?", then Cancelled; shows "Total", not "Paid"; no "not charged" claim                                                                                                                                                                                       |
| Offline: airplane mode, cold start, saved QR                                                   | B     | 16        | **PASS.** "You are offline. Showing what is saved on this phone." The QR opens                                                                                                                                                                                                              |
| Reconnect                                                                                      | B     | 16        | **PASS.** The banner clears                                                                                                                                                                                                                                                                 |
| Razorpay closed without paying                                                                 | B     | 15 and 16 | **NOT RUN on vc13.** The emulator process crashed as Razorpay's screen opened, twice with two emulators and once alone; the same screen opened and paid normally between the crashes. The Razorpay code is unchanged since vc12, which passed this check on the moto g31. Repeat on a phone |

## 4. Defects

| ID  | Severity | Defect                                                                                         | Status                                                                                                                                                    |
| --- | -------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D5  | Medium   | US visitor with no city saw "No events are on sale yet"                                        | **Fixed in vc13** (PR 719), seen on Android 15 and 16 against production                                                                                  |
| D6  | Medium   | After a Stripe payment the browser did not return to the app                                   | **Fixed in vc13 (app)** (PR 723). Needs the production website and API settings (`12-PRODUCTION-RUNBOOK.md`). Until then buyers close the page themselves |
| D7  | Low      | Seat map said "Screen" for stage layouts                                                       | **Fixed in vc13** (PR 720)                                                                                                                                |
| D8  | Low      | Stripe page named the booking id, not the event                                                | **Fixed on the server** (PR 722, merged, not deployed)                                                                                                    |
| D9  | High     | A Stripe return link opened Home                                                               | Fixed in PR 723 before merge                                                                                                                              |
| D10 | Medium   | A signed-out link that needs an account opened Home after sign-in                              | Fixed in PR 723 before merge                                                                                                                              |
| D11 | Low      | An event or film link from outside the app could open its page twice (Back needed two presses) | **Open in vc13.** Fixed in PR 725 (CI and emulator checked), needs approval; ships in the next build                                                      |

## 5. What is not certified yet

1. **QA integration of PRs 722 and 723.** The website hand-over page and the API flag were
   not deployed to QA. The Railway QA project token was deleted on the Railway side
   ("Project Token not found"), and the GitHub `RAILWAY_TOKEN_QA` secret has been rejected
   since 2026-11-05. The hand-over page was checked on a phone against a local build; the
   app half with the exact link the page sends.
2. **A physical phone with vc13.** The moto g31 was not connected for this build. vc12 was
   run on it.

## 6. To test in Internal testing (physical phones)

1. Install from the Play opt-in link (Play-signed build). First launch; no Play Protect
   warning.
2. Razorpay: pay once, and close once without paying, on the moto g31 and one Android 15/16
   phone.
3. After the production settings in `12-PRODUCTION-RUNBOOK.md`: a Stripe payment returns to
   the app. Needs a US event and approval for a real payment, or the QA check above once QA
   can be deployed.
4. App Links, after `ANDROID_APP_LINKS` is set: a `www.eticketsgo.com/events/...` link opens
   the app.
5. Phone sign-in with an SMS code, one per country (India and US), on numbers you control.
6. A 720 px-wide phone, a large font size, and TalkBack.
7. Account deletion and registration in production, using a throwaway account.

## 7. Production submission: what is missing

- **Production settings:** `12-PRODUCTION-RUNBOOK.md` (website and API on 333552cb, the
  app-return setting, App Links).
- **Production data:** a real free event and a reviewer account (`04-REVIEWER-ACCESS.md`).
- **Owner steps:** the Play Console items in `08-RELEASE-CHECKLIST.md`, section B.
- **Legal:** the India grievance officer is not named.
- **Tax:** GST is not applied in production. This does not block the app, but it is a
  business decision; see `docs/guides/INDIA-GST-PRODUCTION-FINDINGS-2026-12-05.md`.

## 8. Security review summary

- **Secrets.** None in the bundle. The upload key stays on EAS. There are no credentials in
  this package; the reviewer password goes only into Play Console.
- **Transport.** HTTPS only. The API URL is fixed at build time. No cleartext traffic.
- **Tokens.** Stored in expo-secure-store (Android Keystore) and excluded from backup. Sign-out
  and account deletion clear them and the offline ticket cache.
- **Payments.** The app never handles card data: Razorpay uses its own SDK screens and Stripe
  uses its hosted page.
- **Return links.** A Stripe return link carries only a booking id. It never confirms a
  payment: the booking screen reads the status from the API, which shows a booking only to
  its owner (another account's id showed "We could not load this booking").
- **Incoming links.** Every incoming link is checked against the scheme and host, and its ids
  are validated before anything opens.
- **Permissions.** Minimal and identical to vc12. No location, camera, storage, contacts or
  SMS.
- **No reviewer bypass.** No test OTP, no hard-coded account, no environment switch.
