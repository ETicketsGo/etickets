# QA and security certification: ETicketsGo Android 1.0.0 (versionCode 14)

Status on 2026-12-06. **This is not a full certification.** Three things are still open:

- vc14 has not run on a physical phone (no phone was connected). Section 6 lists what to run
  from Internal testing.
- A new Razorpay test payment was not completed on QA 4f606ad3. Razorpay's own form asked for
  a mobile number and refused placeholder numbers; a real person's number was not used. The
  Razorpay code is unchanged since vc13, where a Razorpay test payment passed.
- The iOS app was not run (no Mac). Only the website's iPhone behaviour was checked.

Everything else below was run.

## 1. Verdict

| Track                       | Decision  | Why                                                                                                                                                                                                                                                                   |
| --------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Internal testing (vc14)** | **GO**    | Signed, verified, production-configured bundle from a CI-green main. Manifest identical to vc13 except the version code. The Stripe return was certified end to end on QA with the same commit. Internal testing is where the physical-phone run in section 6 belongs |
| **Production submission**   | **NO-GO** | See section 7                                                                                                                                                                                                                                                         |

## 2. Static and build checks

| Check                        | Result                                                                                                                                                         |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source                       | main 4f606ad3: vc13's 333552cb plus PR 725 (app: links open a page once), PR 726 (GST findings, docs) and PR 727 (vc13 docs)                                   |
| CI on main 4f606ad3          | Full `CI` run 47602211976 (lint, typecheck, unit, integration, e2e, migration drift): success. `Mobile CI` run 47602198483: success                            |
| PRs 725/726/727 before merge | All required checks green, mergeable, only the intended files changed                                                                                          |
| Version assignment           | EAS remote versioning, auto-increment 13 to 14. EAS build 94d06d05, production profile                                                                         |
| AAB manifest (bundletool)    | com.eticketsgo.customer, 1.0.0 (14), min 24 / target 36 / compile 36. **Identical to vc13 except `versionCode`** (full diff)                                   |
| Signature                    | `jarsigner -verify`: jar verified. Upload certificate SHA-256 86:D8:AE:AD:...:D5:E3:2A, SHA-1 F0:BD:24:C3:...:9A:60:8C (unchanged since vc3)                   |
| 16 KB page size              | `PAGE_ALIGNMENT_16K`. 104 native libraries (26 per ABI). No 64-bit library below 16 KB LOAD alignment. Universal APK `zipalign -c -P 16 4`: OK                 |
| Release hygiene              | Not debuggable, no cleartext flag, no dev launcher or dev menu. No keystore, source map, google-services or .env file                                          |
| Embedded configuration       | env production, API `https://api.eticketsgo.com/api`, web host `www.eticketsgo.com`, Sentry off, push off                                                      |
| JavaScript bundle scan       | No QA or UAT host, no `eticketsgo.test`. No Razorpay, Stripe or webhook key. No private key. The same three `localhost` development fallbacks as vc12 and vc13 |
| App Links on the device      | `assetlinks.json` on www.eticketsgo.com returns 404 until `ANDROID_APP_LINKS` is set (`12-PRODUCTION-RUNBOOK.md`, step 6)                                      |

## 3. QA certification (2026-12-06)

**QA environment.** Railway QA access was restored with a new QA project token (checked:
project ETicketsGo, environment QA). `api`, `worker` and `customer-web` were deployed pinned
to 4f606ad3. `APP_CHECKOUT_RETURN_ENABLED=true` (api) and
`NEXT_PUBLIC_APP_RETURN_SCHEME_ANDROID=etickets` (customer-web) were set first, with no
deployment. `verify-deployed.mjs`: the three services on 4f606ad3, 6 of 6 behaviour probes
pass. `organizer-web` and `admin-web` stay on c0717a6e, as in production.

**Devices and builds.**

- **QA app:** EAS QA build 8ca82727 of main 4f606ad3, on an Android 16 emulator (API 36) and
  an Android 15 emulator (API 35, host GPU).
- **vc14:** this AAB as a universal APK, re-signed with a local debug key, against the
  production API (Android 15 emulator).
- **Website:** headless Chromium with Android, iPhone and desktop browser identities.

### 3.1 Payments

| Case                                                   | Where                | Result                                                                                                                                                           |
| ------------------------------------------------------ | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stripe paid **in the Android app**, returns to the app | QA app, Android 16   | **PASS.** App, Stripe sandbox (card 4242), the website hands over to `etickets://checkout/return`, the app shows the booking Confirmed, TKT-6E6C7FA2862F         |
| Stripe page names the event (PR 722)                   | QA                   | **PASS.** "Kids Science Saturday $5.60" on every Stripe page                                                                                                     |
| Stripe success, Android browser                        | QA website           | **PASS.** The return URL carries `via=app`; the page offers "Open the ETicketsGo app" with `etickets://checkout/return?booking=...`; booking Confirmed, 1 ticket |
| Stripe card declined (4000 0000 0000 0002)             | QA                   | **PASS.** Payment recorded FAILED, booking still payable during its hold, no ticket                                                                              |
| Pay again after a decline                              | QA                   | **PASS.** Same booking, card 4242: Confirmed, 1 ticket                                                                                                           |
| Stripe cancelled (back link on Stripe's page)          | QA website (Android) | **PASS.** `/checkout/cancel?...&via=app` hands over to `etickets://checkout/cancel`; booking not paid; then released: Cancelled                                  |
| Pending (payment started, not finished)                | QA API               | **PASS.** PENDING_PAYMENT, payment PROCESSING                                                                                                                    |
| Expired hold, Stripe (USD) and Razorpay (INR)          | QA API               | **PASS.** EXPIRED at the hold end, payment FAILED, 0 tickets; paying again is refused (409 `BOOKING_NOT_PAYABLE`)                                                |
| More than 3 unpaid bookings                            | QA API               | **PASS.** The 4th is refused with a clear message                                                                                                                |
| Website buyer (no app) pays with Stripe                | QA website, desktop  | **PASS.** No `via=app`; the buyer lands on the website's confirmation page; Confirmed                                                                            |
| Razorpay checkout opens with the right amount          | QA app and website   | **PASS.** Rs 728.28 on Razorpay's screen in the app and on the website                                                                                           |
| Razorpay closed without paying                         | QA app, Android 15   | **PASS.** "Payment not completed. Your tickets are still held for a few minutes. You can try again." Booking still payable; nothing claims "not charged"         |
| Razorpay test payment completed                        | QA                   | **NOT RUN on 4f606ad3** (see the top of this page). Passed on vc13 (ETG-IND-2026-000178)                                                                         |
| Razorpay payment failure (test "failure" option)       | QA                   | **NOT RUN** (same reason)                                                                                                                                        |

### 3.2 App behaviour

| Case                                                          | Build           | Result                                                                                                  |
| ------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------- |
| Event link, warm start: one page, one Back returns Home (D11) | QA app and vc14 | **PASS**                                                                                                |
| The same link twice at once                                   | QA app and vc14 | **PASS.** One page                                                                                      |
| Event link, cold start                                        | QA app and vc14 | **PASS.** One page                                                                                      |
| The same page again later (legitimate repeat visit)           | QA app and vc14 | **PASS.** Opens again                                                                                   |
| Event A, then a link to event B                               | QA app          | **PASS.** B, then Back to A, then Home                                                                  |
| Film link, warm and cold                                      | QA app          | **PASS.** One page                                                                                      |
| Return link for the buyer's own booking                       | QA app          | **PASS.** Booking Confirmed                                                                             |
| Return link for another person's booking                      | QA app          | **PASS.** "We could not load this booking"                                                              |
| Signed out, return link, then email sign-in                   | QA app          | **PASS.** Sign-in, then the linked booking opens                                                        |
| Booking recovery after the app was killed during Razorpay     | QA app          | **PASS.** "Waiting for payment ... If you paid, we are waiting for your bank to confirm"; release works |
| Refund request                                                | QA app          | **PASS.** "Requested, waiting for the organizer"                                                        |
| Offline: airplane mode, cold start, saved QR; reconnect       | QA app          | **PASS.** "You are offline. Showing what is saved on this phone." The QR opens; the banner clears       |
| Launch against production; Home in Hyderabad                  | vc14            | **PASS**                                                                                                |

### 3.3 Website and iOS

| Case                                                | Result                                                                                                                                                                                                                                           |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hand-over pages, 9 cases (Android, iPhone, desktop) | Android success and cancel hand over to `etickets://`. Without `via=app`, with `via=web` or with a bad booking id, nothing is handed over                                                                                                        |
| iPhone                                              | **Unchanged.** QA has no iOS scheme set (`NEXT_PUBLIC_APP_RETURN_SCHEME` unset, before and after), so an iPhone return goes to the website's confirmation page, as before. The iOS app itself was not run                                        |
| Repo QA specs (`QA_VALIDATE=1`)                     | `qa-discovery-location` 8/8. `qa-price-transparency` 1/2 and `qa-city-empty-states` 3/4: the two failures are test data (Pune now has an event; the chosen event allows 2 tickets and the test asks for 3). Neither page changed in this release |
| `qa-usd-stripe`, `qa-checkout-offers`               | Could not run: the seeded QA account no longer uses the published seed password, and QA has no advertised offer. Their checks were covered by the payment cases above                                                                            |

### 3.4 Money

- Every booking made today (8) adds up: tickets + customer fees + tax = total. Every confirmed
  payment equals the total. The organizer's fee share is 0 under "customer pays fees".
- Prices did not change across the deploy: $5.60 (USD event) and Rs 728.28 (INR event), the
  same as on 9315c639. Production's live India quote is unchanged: Rs 253.98, tax 0.
- The organizer payout pages were not read (they need an organizer or admin sign-in).

## 4. Defects

| ID  | Severity | Defect                                                               | Status                                                           |
| --- | -------- | -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| D5  | Medium   | US visitor with no city saw "No events are on sale yet"              | Fixed in vc13 (PR 719)                                           |
| D6  | Medium   | After a Stripe payment the browser did not return to the app         | **Fixed and certified on QA** (PR 723). Production: runbook      |
| D7  | Low      | Seat map said "Screen" for stage layouts                             | Fixed in vc13 (PR 720)                                           |
| D8  | Low      | Stripe page named the booking id, not the event                      | **Fixed and certified on QA** (PR 722). Production: runbook      |
| D11 | Low      | An event or film link from outside the app could open its page twice | **Fixed in vc14** (PR 725), checked on QA and against production |

Notes, not defects:

- Razorpay asks a buyer for a mobile number when it has none. Real buyers type their own.
- A phone with both the QA app and the production app asks which one opens `etickets://`.
  Buyers have one app.

## 5. What is not certified yet

1. A physical phone with vc14.
2. A completed Razorpay test payment and a Razorpay failure on QA 4f606ad3.
3. The iOS app.
4. Organizer payout totals after today's QA bookings.

## 6. To test in Internal testing (physical phones)

1. Install from the Play opt-in link (Play-signed build). First launch; no Play Protect
   warning.
2. Razorpay on a phone with your own number: pay once, fail once (test mode), close once
   without paying. On the moto g31 and one Android 15/16 phone.
3. After the production steps in `12-PRODUCTION-RUNBOOK.md`: a Stripe payment returns to the
   app. Needs a US event and approval for a real payment.
4. App Links, after `ANDROID_APP_LINKS` is set: a `www.eticketsgo.com/events/...` link opens
   the app once; Back returns to where you were.
5. Phone sign-in with an SMS code, one per country (India and US), on numbers you control.
6. A 720 px-wide phone, a large font size, and TalkBack.
7. Account deletion and registration in production, using a throwaway account.

## 7. Production submission: what is missing

- **Production settings:** `12-PRODUCTION-RUNBOOK.md` (api, worker and customer-web on
  4f606ad3; the app-return setting; App Links).
- **Production data:** a real free event and a reviewer account (`04-REVIEWER-ACCESS.md`).
- **Owner steps:** the Play Console items in `08-RELEASE-CHECKLIST.md`, section B.
- **Legal:** the India grievance officer is not named.
- **Tax:** GST is not applied in production. This is a separate business decision; see
  `docs/guides/INDIA-GST-PRODUCTION-FINDINGS-2026-12-05.md`. Nothing here changes it.

## 8. Security review summary

- **Secrets.** None in the bundle. The upload key stays on EAS. The reviewer password goes
  only into Play Console.
- **Transport.** HTTPS only. The API URL is fixed at build time. No cleartext traffic.
- **Tokens.** Stored in expo-secure-store (Android Keystore) and excluded from backup.
  Sign-out and account deletion clear them and the offline ticket cache.
- **Payments.** The app never handles card data: Razorpay uses its own SDK screens and
  Stripe uses its hosted page.
- **Return links.** A return link carries only a booking id and never confirms a payment.
  The booking screen asks the API, which shows a booking only to its owner (checked on QA).
- **Incoming links.** Checked against the scheme and host; ids are validated; one handler
  navigates, and a page already showing is not opened again.
- **Permissions.** Identical to vc13. No location, camera, storage, contacts or SMS.
- **No reviewer bypass.** No test OTP, no hard-coded account, no environment switch.
