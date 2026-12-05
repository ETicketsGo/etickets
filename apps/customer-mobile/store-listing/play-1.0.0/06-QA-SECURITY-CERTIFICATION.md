# QA and security certification: ETicketsGo Android 1.0.0 (versionCode 11)

Date: 2026-12-05. Build: EAS da8aeefb, main 9315c639. Scope: everything that could be
proven without Google Play and without a physical phone. Section 5 lists what still needs
Internal testing on a real device.

## 1. Verdict

| Track                       | Decision  | Why                                                                                                                                                                                                                                                                                                 |
| --------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Internal testing (vc11)** | **GO**    | Signed, verified, production-configured bundle; static checks green; core journeys pass on Android 14 and Android 16 emulators; no release-blocking defect open. Internal testing has no public users and no Google review.                                                                         |
| **Production submission**   | **NO-GO** | Production has no public events (a reviewer would see an empty app); no reviewer account yet; two medium defects are fixed in PRs 716 and 717 but not merged or built (vc12); payment completion and Stripe US are unproven in the app; App Links not set. See `08-RELEASE-CHECKLIST.md` section B. |

## 2. Static and build checks

| Check                                                                                                  | Result                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub CI on 9315c639 (`CI` run 47512325129: lint, typecheck, unit, integration, e2e, migration drift) | success                                                                                                                                                                                                 |
| Mobile CI on main (last mobile-touching merges, e.g. run 47465149747)                                  | success                                                                                                                                                                                                 |
| `typecheck:mobile`                                                                                     | 0 errors                                                                                                                                                                                                |
| `eslint` (app)                                                                                         | 0 errors, 2 warnings (an unused disable comment and a `require` in one test file)                                                                                                                       |
| Jest (app)                                                                                             | 323/323 passed (2 warm runs). The first cold run timed out 2 render tests at Jest's 5 s default under load; fixed in PR 716 with an explicit timeout                                                    |
| Dependency audit, dependency review, secret scan (CI on PR 716)                                        | pass                                                                                                                                                                                                    |
| AAB manifest (bundletool)                                                                              | package, version 1.0.0 (11), min 24 / target 36 / compile 36, permissions as listed in BUILD-INFO.txt                                                                                                   |
| Signature                                                                                              | `jarsigner -verify`: jar verified; upload cert SHA-256 86:D8:AE:...:E3:2A (unchanged since vc3)                                                                                                         |
| 16 KB page size                                                                                        | `PAGE_ALIGNMENT_16K`; 52/52 64-bit native libraries with LOAD alignment >= 16 KB; universal APK `zipalign -c -P 16 4`: Verification successful                                                          |
| Release hygiene                                                                                        | not debuggable, no cleartext flag, no dev launcher/menu, no keystore/source map/google-services/.env in the bundle, no QA/UAT host or payment key in the JavaScript                                     |
| Embedded configuration                                                                                 | env production, API `https://api.eticketsgo.com/api`, Sentry off, push off                                                                                                                              |
| API compatibility since vc8/vc10                                                                       | Reviewed PRs 669-715: no customer-visible status values changed; new `PAYMENT_SETUP_UNCONFIRMED` (503) is shown with the server's own wording; request bounds (100 kb, depth 32) far above app payloads |

## 3. Functional certification (emulators)

**Devices.** Android 14 phone emulator (1080 x 2400, 420 dpi) and Android 16 / API 36 phone
emulator (Pixel 7 profile, 1080 x 2400). **Builds.** The production build (universal APK
made from the vc11 AAB, re-signed with a local debug key) against the production API, and
the QA build of the same app source (EAS ecf78106) against QA, where demo events exist.

| Area                                                                               | Result                                   | Notes                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Launch, production API, empty catalogue                                            | PASS (A14, A16)                          | "No events are on sale yet. Check back soon." No crash                                                                                                                                                                                                                    |
| Registration (email)                                                               | PASS                                     | Synthetic account; signed in straight after                                                                                                                                                                                                                               |
| Login: wrong password, then correct                                                | PASS                                     | "The email or password is not right."                                                                                                                                                                                                                                     |
| Logout                                                                             | PASS                                     | Saved tickets removed from the phone                                                                                                                                                                                                                                      |
| Session kept across process death and emulator restart                             | PASS                                     | City and sign-in kept                                                                                                                                                                                                                                                     |
| Account deletion                                                                   | PASS                                     | Type DELETE; "Account deleted"; the API then refuses the login (HTTP 401)                                                                                                                                                                                                 |
| Location: city picker, "near you" groups by country                                | PASS                                     |                                                                                                                                                                                                                                                                           |
| Discovery, categories, Explore, search                                             | PASS                                     |                                                                                                                                                                                                                                                                           |
| Event details (date, time, venue time zone note, organizer, price from)            | PASS                                     |                                                                                                                                                                                                                                                                           |
| Ticket selection (dates, types, quantities, remaining count)                       | PASS                                     |                                                                                                                                                                                                                                                                           |
| Guest at checkout                                                                  | PASS (A16)                               | "Sign in to continue"; guest checkout is web-only by design                                                                                                                                                                                                               |
| Checkout price breakdown (tickets, convenience fee, payment processing fee, total) | PASS                                     | Same total on the Pay button                                                                                                                                                                                                                                              |
| Razorpay sheet opening (QA, test mode)                                             | NOT CERTIFIED HERE                       | The Android 14 emulator process died the moment the sheet opened: a known emulator fault after a cold boot, seen in October with the previously certified APK as well. Payments were then proven on the physical moto g31. Needs Internal testing on a phone (section 5). |
| Interrupted payment: booking "Waiting for payment"                                 | PASS                                     | Booking screen polls; release hold works                                                                                                                                                                                                                                  |
| Release an unpaid hold                                                             | PASS, with defect D1                     |                                                                                                                                                                                                                                                                           |
| Free booking: "Get my tickets", confirmation, QR pass                              | PASS                                     | Server-rendered QR; ticket serial; "Valid"                                                                                                                                                                                                                                |
| My Tickets (upcoming/past, references, statuses)                                   | PASS, with defect D2                     |                                                                                                                                                                                                                                                                           |
| Offline: airplane mode + cold start                                                | PASS                                     | "You are offline. Showing what is saved on this phone"; the QR opens from the saved copy                                                                                                                                                                                  |
| Reconnect, background and resume                                                   | PASS                                     | Banner clears; data refreshes; same screen                                                                                                                                                                                                                                |
| Free cancellation                                                                  | PASS                                     | Booking "Cancelled", QR removed                                                                                                                                                                                                                                           |
| Keyboard: sign-in, sign-up, support form                                           | PASS (A16)                               | Fields stay above the keyboard                                                                                                                                                                                                                                            |
| Keyboard: checkout discount code                                                   | FAIL on A16, defect D3 (fixed in PR 717) |                                                                                                                                                                                                                                                                           |
| Android 16 edge-to-edge insets, system Back                                        | PASS                                     | Back walks checkout > event > home                                                                                                                                                                                                                                        |
| Accessibility labels                                                               | Spot-checked                             | Every control read in this session had a label (uiautomator content-desc), e.g. "Increase Entry tickets", "City: Hyderabad. Tap to change." TalkBack not run                                                                                                              |

## 4. Defects found in this certification

| ID  | Severity   | Defect                                                                                                                                                                                                                                                         | Status                                                                               |
| --- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| D1  | Medium     | A released or lapsed hold that was never paid shows **"Paid Rs 1,440.24"**; a free booking shows "Paid Rs 0". Releasing a hold promised "You have not been charged", which the app cannot know. `PAYMENT_SETUP_UNCONFIRMED` was titled "Something went wrong". | Fixed + tests, **PR 716**                                                            |
| D2  | Low        | Tickets list row says "0 tickets" for an unpaid hold of 3 (the list carries issued tickets only).                                                                                                                                                              | Fixed in **PR 716**                                                                  |
| D3  | Medium     | Android 15+/16 (edge-to-edge): checkout's discount code field and "Apply code" sit behind the keyboard while typing.                                                                                                                                           | Fixed + tests, **PR 717**, verified on the Android 16 emulator with a local QA build |
| D4  | Low (test) | Two booking render tests exceed Jest's 5 s default on a cold or loaded runner.                                                                                                                                                                                 | Fixed in PR 716 (explicit 20 s timeout)                                              |

None of these blocks Internal testing. D1 and D3 should ship before production (vc12).

## 5. Still to test in Internal testing on a physical phone (not provable here)

1. Install from the Play opt-in link (Play-signed build); first launch; no Play Protect warning.
2. Razorpay: one real low-value payment, with your approval (production has no test mode),
   or the QA build with Razorpay TEST on the phone: success, decline, and close-without-paying.
3. Late capture and duplicate-payment prevention: server-side (PRs 669, 711), certified on
   QA through the web on 2026-11-25 and 2026-12-04. Repeat one "close the sheet, then pay
   again" on the phone.
4. Stripe (United States): in-app checkout opens Stripe in a Custom Tab and returns. Never
   verified in the app, because no Stripe-ready US organizer exists on QA.
5. Phone sign-in with an SMS code (needs the production SMS route for the number's country).
6. Session renewal over hours of real use. The rules are covered by unit tests
   (`api-client-renewal.test.ts`, 213 lines) and API integration tests.
7. App Links once `ANDROID_APP_LINKS` is set: a `www.eticketsgo.com/events/...` link opens
   the app.
8. Smaller screens (720 px wide), large font sizes, TalkBack, a 16 KB-page device or
   emulator image, and tablets/foldables. On large screens Android 16 ignores the app's
   portrait lock, so the layout there is untested; tablets are not a target for 1.0.0.

## 6. Security review summary

- **Secrets.** None in the bundle. The upload key stays on EAS. No credentials in this
  package. The reviewer password goes only into Play Console.
- **Transport.** HTTPS only; the API URL is fixed at build time; no cleartext.
- **Tokens.** Stored in expo-secure-store (Android Keystore) and excluded from backup
  (`secure_store_backup_rules`, `secure_store_data_extraction_rules`). Sign-out and deletion
  clear them and the offline ticket cache.
- **Session renewal.** One renewal at a time; a lost reply is not treated as theft; a
  dropped connection does not sign out (PRs 673-675).
- **Payments.** The app never handles card data (Razorpay SDK screens, Stripe hosted page).
  The booking state always comes from the server. Duplicate orders are prevented
  server-side (write-ahead order attempts, PR 711).
- **Permissions.** Minimal. No location, camera, storage, contacts or SMS. Overlay, storage
  and settings permissions are blocked in `app.config.ts`.
- **Logging.** Sentry is off. When it is turned on it sends the account id only
  (`sendDefaultPii: false`).
- **No reviewer bypass.** No test OTP, no hard-coded account, no environment switch.
