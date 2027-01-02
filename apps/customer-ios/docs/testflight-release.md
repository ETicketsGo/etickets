# TestFlight and App Store release

What stands between the native app on `main` and a TestFlight build, who does each step, and the
order. Nothing here is done by an automated session without the owner's explicit approval:
uploading, submitting and enabling production are owner decisions.

## Status (2026-12-28, iOS scope frozen, PR #767)

### Code readiness

| Area                         | State                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Branch                       | `feat/ios-release-readiness-dec`; see the PR for the last tested commit. Up to date with `main` (93ed1794, includes #845 and #846), no conflicts. Outside `apps/customer-ios` the PR only carries its earlier API/shared groundwork (15 files); no Android or web screens changed                                                     |
| Features                     | Caught up with `main`. Includes all-in prices, the app version gate, cancelled shows, the online join link, phone-only checkout, saved events on the account, and ticket bundles and add-ons. Apple Wallet is built and hidden until the server can sign passes (section 7, row 15)                                                   |
| Business rules               | Mobile sign-in is still mandatory, and guest checkout stays web-only. Paid online events are not sold in the app (App Store 3.1.3(d)). The server quote sets every price; the app does no price arithmetic                                                                                                                            |
| Prod build                   | The committed `Config/Prod.xcconfig` keeps every production switch `NO` (a unit test enforces it). The App Store build turns sign-in, booking and checkout on at archive time only (section 3c). Bundle ID `com.eticketsgo.customer`                                                                                                  |
| Unit and integration tests   | 315: 307 pass, 8 gated live tests skipped, 0 failed (iPhone SE simulator, iOS 17.5, 2027-01-01)                                                                                                                                                                                                                                       |
| UI regression (latest build) | 36 / 36 on iPhone SE simulator (iOS 17.5) and on iPhone 17 Pro Max simulator (iOS 26.3); the 3 live-QA tests skip in the mock build. **Physical iPhone SE (2nd gen, iOS 26.5): 39 / 39** (3 read-only live QA + 36 journeys). The iPhone 17 Pro Max on iOS 27.2.1 needs Xcode 27 for automated tests; the app installs and runs there |
| Visual review                | Every journey's screenshots on the smallest and largest iPhones, physical SE included, at default and the largest text sizes, plus events with long names and no picture. Type sizes are fluid by screen width (375–440pt, like CSS clamp), with Dynamic Type on top                                                                  |
| Not covered                  | iOS 18 (no simulator runtime on the build Mac); profiling in Instruments                                                                                                                                                                                                                                                              |
| GitHub checks                | Run on every push to PR #767 (CI, Mobile CI, Security & Supply Chain)                                                                                                                                                                                                                                                                 |

### External certification requirements (not verified by any automated run)

| Requirement                                                          | Needs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live QA payment, booking, refund and account deletion on the iOS app | QA sign-in on the phone and a throwaway QA account (section 6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Check-in at the door                                                 | A QA organizer or check-in staff login, plus the approvals in section 5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Apple Wallet passes                                                  | Apple Pass Type ID certificate as `APPLE_PASS_TYPE_ID`, `APPLE_PASS_CERT_PEM`, `APPLE_PASS_KEY_PEM` (and passphrase) on the API                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Signing                                                              | **Done 2026-12-29**: DeepTrics LLC team (`4WZ3D547AU`) signed in on the build Mac. `com.eticketsgo.customer` registered by automatic signing. A signed Prod archive and an App Store export (Apple Distribution, `beta-reports-active`, no `get-task-allow`) were checked locally. Nothing uploaded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| App Store Connect app record                                         | Done 2026-12-29 (SKU `ETICKETSGO-IOS`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Internal TestFlight                                                  | **1.0.0 (1) uploaded 2026-12-29**: the QA certification build (section 3a). No App Store submission. **1.0.0 (3) uploaded 2026-12-31** (internal testing only): the same QA build with the latest market fixes (each city is sent with its own country). Checked first: 311 unit tests (303 passed, 8 opt-in live skipped, 0 failed), 4/4 live QA journeys in both markets on the iPhone SE simulator, and 38/38 mock UI journeys. **1.0.0 (4) uploaded 2027-01-01** (internal testing only): synced with main after #845/#846. The market comes from a saved choice or the phone's time zone, otherwise "Choose your country". Checked first: 303 unit tests passed (8 opt-in live skipped, 0 failed), 39/39 mock UI journeys, 5/5 live QA journeys (India, US, Canada, no-country prompt, movie seats) on a fresh install, and the QA universal link opening the app on the iPhone SE simulator                                                        |
| App Store 1.0.0 (5)                                                  | **Release candidate rebuilt locally 2027-01-02 from PR #848 (`64e17259`, `main` plus the www fix); not uploaded, not submitted.** Built with the section 3c command: `ALLOW_MUTATIONS`, `PROD_LAUNCH_APPROVED`, `ALLOW_BOOKING_WRITES` and `NATIVE_CHECKOUT` = `YES`; `PUSH_ENABLED` = `NO`; QA test accounts empty. Archive checked: production API, `ETGWebHost` and `applinks:www.eticketsgo.com`, no QA hosts, test keys, demo accounts or sample files. No production server setting was changed. Checked first: 315 unit tests (307 passed, 8 gated live skipped, 0 failed) and 39/39 mock UI journeys. The signed App Store export waits for the Xcode account to be signed in again (its token expired, so the cloud-managed Apple Distribution certificate is unavailable). Still owed before upload: the section 6 QA certification (the dedicated QA credentials have not reached the Mac yet), and the owner's approval to upload and submit |
| App Store 1.0.0 (2)                                                  | **Superseded by 1.0.0 (5)**, because internal builds 3 and 4 used those numbers. Earlier record: **prepared locally, not uploaded.** Source `fe8264aa` (includes the market fix), checked 2026-12-30: 311 unit tests (303 passed, 8 opt-in live tests skipped, 0 failed); 37/37 UI journeys on iPhone SE (iOS 17.5) and Pro Max (iOS 26.3) simulators; physical iPhone SE: 4/4 live QA journeys (both markets) and 36/37 mock journeys. The add-on journey's tap lands on the phone's AssistiveTouch button, which sits over the "+"; it passes on both simulators. Prod archive com.eticketsgo.customer 1.0.0 (2) scanned clean (no QA hosts, test keys, demo accounts or sample files). Store pack: `store-listing/appstore-1.0.0/`                                                                                                                                                                                                                    |
| Checkout return to the app (QA)                                      | **Configured (2027-01-01)**: the QA website returns to `etgnative-qa` (iOS) and `etickets` (Android) (runtime-config.js); the owner confirmed `APP_CHECKOUT_RETURN_ENABLED` on the QA API and both providers in test mode. A signed-out return link does nothing, and a return is never taken as proof of payment (the server is asked). A full paid return still needs a signed-in QA booking on a device                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Universal links                                                      | **QA on (checked 2027-01-01)**: qa.eticketsgo.com and Apple's CDN serve the association file for both app IDs (`4WZ3D547AU.com.eticketsgo.customer`, `…customer.native.qa`), with checkout pages excluded. A QA event link opened the QA app on that event in the simulator. Production: the app uses www.eticketsgo.com (Stripe returns land there too). Still off until the production app ID is added to production customer-web                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Newest devices                                                       | Automated tests on iOS 27 need Xcode 27                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Push notifications, Apple Pay, Sign in with Apple                    | Paid team capabilities; not testable on a personal team                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| CI on the PR                                                         | GitHub Actions billing / spending limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| QA deploys from GitHub                                               | Railway QA token (section 5). QA currently runs 6577af56                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## 1. Apple enrollment checklist (owner)

1. Enroll the **organization** (not an individual) in the Apple Developer Program. You need a D-U-N-S number for the legal entity, and approval can take several days.
2. In Certificates, Identifiers & Profiles, register the App ID **`com.eticketsgo.customer`** with the **Associated Domains** capability.
   - If the ID is already taken by another team, stop and decide on a new one. The Prod bundle ID lives only in `Config/Prod.xcconfig`.
   - Also register `com.eticketsgo.customer.native.qa` if QA builds go to TestFlight too.
3. Add the build Mac's Apple ID to the team as Admin or App Manager, and sign in under Xcode > Settings > Accounts.
4. Copy `Config/Signing.local.xcconfig.example` to `Config/Signing.local.xcconfig`, which is gitignored, and set `DEVELOPMENT_TEAM` to the Team ID shown under Membership details. Never commit it.
5. In App Store Connect, create the app record:
   - **Name:** ETicketsGo
   - **Bundle ID:** `com.eticketsgo.customer`
   - **SKU:** your choice
   - **Primary language:** English

## 2. App Store Connect metadata (owner)

- **Privacy "nutrition label":** must match `ETicketsGo/Resources/PrivacyInfo.xcprivacy` **plus** what the Razorpay SDK declares, because App Store labels cover third-party SDKs in the app.
  - Collected by the app, linked to the user, for app functionality: name, email address, phone number, user ID, purchase history, and customer support (the reason typed with a refund request).
  - Added by the Razorpay SDK (its `RazorpayStandard.framework/PrivacyInfo.xcprivacy`, 1.5.9), none used for tracking: **Payment info** (linked; app functionality, analytics, product personalization), **Device ID** (linked; analytics, personalization, app functionality), **Product interaction** (linked), **Crash data** (linked; analytics), **Other diagnostic data** (not linked; analytics), **Physical address** (linked; analytics, app functionality), and name, email and phone number again with analytics and personalization purposes. Generate Xcode's privacy report from the archive (Organizer > Generate Privacy Report) and answer from it.
  - The SDK's manifest lists email as the string `Email address` rather than `NSPrivacyCollectedDataTypeEmailAddress`; declare email in App Store Connect anyway (the app already does).
  - "Country of residence" (Edit profile) is a self-declared profile choice, not device location. It was judged not to be Location data; review this if the owner disagrees.
  - No tracking.
  - Card and UPI details are entered in Razorpay's Checkout (INR) or Stripe's hosted page (USD/CAD); they never reach ETicketsGo.
- **URLs:**
  - Support: `https://eticketsgo.com/help`
  - Privacy policy: `https://eticketsgo.com/privacy`
- **Account deletion (Guideline 5.1.1(v)):** in the app under Profile > Delete account.
- **App Review:**
  - Provide a demo customer account. The account must have **no** organization, because deleting a sole organization owner's account is refused.
  - Notes should say that payments are made on Stripe's hosted page (USD/CAD) or in Razorpay Checkout (INR, UPI and cards); tickets are physical-event services, so Apple's in-app purchase rules do not apply.
  - Notes should say that tickets are for in-person events (guideline 3.1.3(e)). Paid tickets to online events aren't sold in the app, and free registration is allowed (see [app-store-payments.md](app-store-payments.md)).
  - If the build is submitted with `ALLOW_BOOKING_WRITES = NO`, booking shows "isn't available in the app yet". Expect questions under 2.1/4.2, or enable booking for review.
- **Compliance audit (2026-12-12):** see "App Store compliance checklist" below.
- **Export compliance:** answered in the build (`ITSAppUsesNonExemptEncryption = NO`, HTTPS only).
- **Media:** screenshots for 6.9" and 6.5" iPhone, plus the 1024px app icon (already in the asset catalog).

## Apple compatibility (checked 2026-12-13 against Apple's own pages)

| Fact                                            | Value                                                                                                  | Source                                                    |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| Latest iOS                                      | iOS 27.2.1 (9 Nov 2026), iPhone 11 and later                                                           | support.apple.com/en-us/149715, /100100                   |
| App Store build requirement (since 28 Apr 2026) | Xcode 26+, iOS 26 SDK; deployment target iOS 13+                                                       | developer.apple.com/support/upcoming-requirements         |
| This app                                        | Xcode 26.3, iOS 26.2 SDK, deployment target iOS 17.0, iPhone only                                      | Config/Base.xcconfig                                      |
| Oldest iPhones that run iOS 17                  | iPhone XR, XS, XS Max, SE (2nd gen) and every later model                                              | support.apple.com/guide/iphone/iphe3fa5df43/17.0/ios/17.0 |
| Paid online (one-to-many, real-time) events     | Must use in-app purchase (3.1.3(d)); the app does not sell them, IAP not built (owner approval needed) | App Review Guidelines; docs/app-store-payments.md         |

| Device / OS                                                                                  | How tested                              | Result                                      |
| -------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------- |
| iPhone 17 Pro Max, iOS 27.2.1 (physical)                                                     | Live QA journeys + full suite on device | Pass                                        |
| iPhone SE (3rd gen), 13 mini, 16e, 17 (dark), Air, 16 Plus, 17 Pro Max — iOS 26.3 simulators | Design tours, screens reviewed          | Pass                                        |
| iPhone 15, iOS 17.5 (minimum supported) simulator                                            | Full suite: 261 unit + 34 UI tests      | Pass (after fixing two iOS 17-only defects) |
| iPhone 17e, iPhone 18 family, iPhone Duo; iOS 27 simulators                                  | Not possible with Xcode 26.3            | Untested (needs Xcode 27)                   |

## 3. Signed archive (engineer, after section 1)

```sh
cd apps/customer-ios
xcodebuild archive -project ETicketsGo.xcodeproj -scheme "ETicketsGo Prod" -configuration Prod \
  -destination 'generic/platform=iOS' -archivePath build/ETicketsGo.xcarchive -allowProvisioningUpdates
```

Check the archive before anything leaves the Mac:

- the bundle ID
- the `associated-domains` entitlement (`applinks:www.eticketsgo.com`; the bare eticketsgo.com only forwards its home page to www, so it cannot serve the association file)
- all four production switches still `NO` in `Info.plist`

**Uploading to TestFlight needs the owner's explicit approval.**

## 3a. Internal TestFlight build for QA certification (done 2026-12-29: 1.0.0 (1))

Certifying booking and payment without moving real money means testing against QA. QA uses test
payment keys, and the API refuses live Stripe/Razorpay keys outside staging/production unless
`PAYMENT_ALLOW_LIVE_KEYS_LOWER_ENV=true`. So the internal TestFlight build is the QA environment
under the App Store record's bundle ID, compiled as a release build. It shows as "ETicketsGo QA".

```sh
cd apps/customer-ios
# Needs Config/QA.local.xcconfig on the build Mac (gitignored): QA_TEST_ACCOUNTS,
# ALLOW_BOOKING_WRITES = YES, NATIVE_CHECKOUT = YES. Only the allow-listed accounts can write.
xcodebuild archive -project ETicketsGo.xcodeproj -scheme "ETicketsGo QA" -configuration QA \
  -destination 'generic/platform=iOS' -archivePath build/ETicketsGo-TFQA.xcarchive -allowProvisioningUpdates \
  ETG_QA_BUNDLE_ID=com.eticketsgo.customer SWIFT_ACTIVE_COMPILATION_CONDITIONS=QA_BUILD \
  SWIFT_OPTIMIZATION_LEVEL=-O SWIFT_COMPILATION_MODE=wholemodule GCC_OPTIMIZATION_LEVEL=s \
  ENABLE_TESTABILITY=NO DEBUG_INFORMATION_FORMAT=dwarf-with-dsym ONLY_ACTIVE_ARCH=NO
# Upload (internal testing only): exportArchive with method app-store-connect, destination upload,
# testFlightInternalTestingOnly = true.
```

- Pass the compile settings on the command line, not through `-xcconfig`. An `-xcconfig` file also
  applies to the Razorpay package and forces Swift 6 strict concurrency on it.
- Every upload needs a higher build number (`CURRENT_PROJECT_VERSION`). The App Store build of
  1.0.0 is the Prod configuration at build 2 or later.
- From April 2027, App Store Connect needs the iOS 27 SDK (Xcode 27).

## 3b. Production release configuration

The three app switches below are applied to the App Store build at archive time (section 3c; owner
approval 2027-01-02, for preparing the build only). `Config/Prod.xcconfig` itself is not changed.
The server and App Store Connect lines are **not applied**: each waits for the owner.

| Where                                    | Setting                                   | Value                                                          | Why                                                                                                                                                      |
| ---------------------------------------- | ----------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Config/Prod.xcconfig`                   | `ALLOW_MUTATIONS`, `PROD_LAUNCH_APPROVED` | `YES`                                                          | Sign-in and sign-up for everyone (section 4)                                                                                                             |
| `Config/Prod.xcconfig`                   | `ALLOW_BOOKING_WRITES`                    | `YES`                                                          | App Review must be able to book (App Store 2.1)                                                                                                          |
| `Config/Prod.xcconfig`                   | `NATIVE_CHECKOUT`                         | `YES` (App Store build)                                        | Paid bookings are paid in the app. Real money moves only if production's payment keys are live, which is a server setting this switch never changes      |
| `Config/Base.xcconfig`                   | `CURRENT_PROJECT_VERSION`                 | `5`                                                            | Builds 1, 3 and 4 were internal QA TestFlight builds; 2 was never uploaded                                                                               |
| Production customer-web                  | `APPLE_APP_IDS`                           | `4WZ3D547AU.com.eticketsgo.customer`                           | Universal links for www.eticketsgo.com (read at request time; restart only). Its association file is 404 today                                           |
| Production API                           | `APP_CHECKOUT_RETURN_ENABLED`             | `true`                                                         | **Already `true`** (read-only check from the Windows session, 2027-01-02). Hosted checkout returns into the app (the app still confirms with the server) |
| Production customer-web (build argument) | `NEXT_PUBLIC_APP_RETURN_SCHEME`           | `etgnative`                                                    | Not set yet; needs a rebuild                                                                                                                             |
| App Store Connect                        | App Review notes                          | A reviewer account on production and a free or low-price event | Review must reach checkout; paid online events are not sold in the app (3.1.3(d))                                                                        |

## 3c. App Store build command

```sh
cd apps/customer-ios
xcodebuild archive -project ETicketsGo.xcodeproj -scheme "ETicketsGo Prod" -configuration Prod \
  -destination 'generic/platform=iOS' -archivePath build/ETicketsGo-AS5.xcarchive -allowProvisioningUpdates \
  DEVELOPMENT_TEAM=4WZ3D547AU ALLOW_MUTATIONS=YES PROD_LAUNCH_APPROVED=YES ALLOW_BOOKING_WRITES=YES NATIVE_CHECKOUT=YES
# Then exportArchive with method app-store-connect and destination export (local .ipa, nothing uploaded).
```

Check the exported app's `Info.plist` (`ETGAllowMutations`, `ETGProdLaunchApproved`, `ETGAllowBookingWrites`,
`ETGNativeCheckout` = `YES`, `ETGPushEnabled` = `NO`, `ETGQATestAccounts` empty) before any upload.

## 4. Production enablement (owner decision, per switch)

All of these are `NO` in `Config/Prod.xcconfig`, and a unit test fails if any of them changes there. The App Store build sets them at archive time (section 3c).

| Switch                                     | Turns on                                                                                                                                                                                                                                                                                                                    | Prerequisite                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ALLOW_MUTATIONS` + `PROD_LAUNCH_APPROVED` | Sign-in, sign-up and account deletion for everyone                                                                                                                                                                                                                                                                          | Launch approval. Both must be `YES`; either alone does nothing                                                                                                                                                                                                                                                             |
| `ALLOW_BOOKING_WRITES`                     | Holds and payments (refunds of existing bookings need only the switch above)                                                                                                                                                                                                                                                | The above, plus a decision to sell                                                                                                                                                                                                                                                                                         |
| `NATIVE_CHECKOUT`                          | Paying for a paid booking in the app: Stripe's hosted page (USD/CAD) or Razorpay Checkout (INR). **Off:** free bookings still confirm (the server confirms them on creation, no checkout); a paid booking is held and the customer is told to finish paying on eticketsgo.com. Refunds, tickets and QR codes are unaffected | Live Stripe and Connect activated (docs/ops/PRODUCTION-READINESS-2026-10.md, item 8); live Razorpay keys and webhook for INR. Until the production return settings in section 3b are applied, a Stripe payment does not jump back into the app: the customer closes the payment sheet and the app confirms with the server |

## 5. Owner blockers outside Apple

1. **Railway QA token.**
   - The `deploy-railway.yml` dispatch for QA fails at its first step with "Invalid RAILWAY_TOKEN". The last successful workflow deploy was 2026-08-27.
   - Fix: create a new project token for the QA environment in Railway and store it as `RAILWAY_TOKEN_QA` on the `qa` GitHub Environment.
   - Before the next QA deploy, set:
     - `APP_CHECKOUT_RETURN_ENABLED=true` on the QA API
     - `NEXT_PUBLIC_APP_RETURN_SCHEME=etgnative-qa` on QA customer-web. It is a build argument, so set it before the build.
   - After the Team ID exists, also set `APPLE_APP_IDS=<TEAMID>.com.eticketsgo.customer` on QA customer-web.
2. **Stripe Connect test onboarding.**
   - A disposable US QA organizer has a Stripe test connected account in `ONBOARDING`.
   - Stripe's hosted onboarding shows a CAPTCHA to automated browsers, so a person has to finish it. In the organizer console: Payouts > continue setup, then Stripe's "Use test phone number" and test-data buttons. It takes about two minutes.
3. **QA admin approvals.** The disposable organizer organization (PENDING) and its free test event (UNDER_REVIEW) need approving in the QA admin console before check-in can be certified.

## 6. QA certification still to run (after section 5)

The harness is in the unit tests and is off until its credentials are set in the environment of
the test run (never committed): `ETG_QA_CERT=1`, `ETG_QA_ALLOW_BOOKING_MUTATIONS=1`,
`ETG_QA_EMAIL`/`ETG_QA_PASSWORD` (the approved seed customer), `ETG_QA_CERT_EVENT_SLUG`,
`ETG_QA_STAFF_EMAIL`/`ETG_QA_STAFF_PASSWORD` (check-in staff of that event); for deletion,
`ETG_QA_ALLOW_ACCOUNT_DELETION=1` and `ETG_QA_DELETION_EMAIL`/`ETG_QA_DELETION_PASSWORD` (a disposable
account, refused if it equals `ETG_QA_EMAIL`). Run with `-only-testing:ETicketsGoTests/QABookingCertificationTests`
and `-only-testing:ETicketsGoTests/QAAccountDeletionTests` (pass the variables as `TEST_RUNNER_ETG_…`).

Run with [qa-booking-certification.md](qa-booking-certification.md). It changes QA data only with written approval.

1. Paid USD event from the onboarded organizer:
   1. Hold, then Stripe test checkout (`4242 4242 4242 4242`).
   2. Webhook confirmation, then the ticket and its QR.
2. Declined card (`4000 0000 0000 0002`): the booking stays unpaid and the hold is released.
3. Check-in:
   - first scan admitted
   - second scan refused as a duplicate
   - a cancelled or unpaid booking's ticket refused (#469)
4. On a signed QA build, with QA redeployed:
   - The checkout return comes back into the app, and the app confirms by polling the server, not by trusting the return.
   - Universal links (`/events`, `/movies`, `/booking`) open the right screens.

## App Store compliance checklist (audited 2026-12-12)

| Item                                    | Guideline          | State                                                                                                                                                                                                                                            |
| --------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Account deletion                        | 5.1.1(v)           | ✅ Profile > Delete account. It explains the consequences (as Android does) and asks for "DELETE" typed to confirm. It needs no password, so phone-only accounts can delete too. It names the account being deleted                              |
| Payments for in-person tickets          | 3.1.3(e)           | ✅ Stripe/Razorpay, no IAP                                                                                                                                                                                                                       |
| Online events                           | 3.1.3(d), 3.1.1(a) | ✅ Paid tickets aren't sold, prices are hidden, and there's no steering link. Free tickets are allowed. HYBRID is an owner/legal decision ([app-store-payments.md](app-store-payments.md))                                                       |
| Sign in with Apple                      | 4.8                | Not required: own email/password and phone OTP only, no third-party login                                                                                                                                                                        |
| Privacy policy in the app               | 5.1.1(i)           | ✅ Profile > Support, and on the sign-in sheet (terms and privacy links)                                                                                                                                                                         |
| Privacy manifest                        | —                  | ✅ `PrivacyInfo.xcprivacy`: no tracking. Required-reason API: only `UserDefaults` (CA92.1, the app's own preferences). No file timestamps, system uptime or disk space APIs (grepped). Customer support added for refund reasons                 |
| Usage strings                           | 5.1.1              | None needed: no camera, photos, location, contacts, calendar, notifications or Face ID                                                                                                                                                           |
| Export compliance                       | —                  | `ITSAppUsesNonExemptEncryption = NO` (HTTPS and Keychain only)                                                                                                                                                                                   |
| Placeholder features                    | 2.1                | ✅ "Soon" rows removed. Diagnostics ("Environment / Server / Writes") hidden in Prod; Prod shows the version only                                                                                                                                |
| Other platforms and "beta/test" wording | 2.3.10             | ✅ No user-facing "Android", "beta" or "TestFlight". "Test payment provider" exists only in the MOCK build's simulated checkout. "Test event" is the API's QA-only content label (null in production). "in this build" booking messages reworded |
| Debug features                          | 2.3.1              | ✅ Every `-ETG…` launch argument is inside `#if DEBUG`; the Prod configuration doesn't define `DEBUG`. MOCK sample credentials show only when `environment == .mock`                                                                             |
| Demo account                            | 2.1                | Owner: provide a QA/Prod customer account with no organization (a sole organizer owner can't delete)                                                                                                                                             |
| Minimum functionality                   | 4.2                | Native app with discovery, seat maps, tickets, offline wallet and receipts. Booking must be enabled at submission (see above)                                                                                                                    |

## 7. Feature gaps against Android

Superseded by [feature-parity.md](feature-parity.md) (Web × Android × iOS, with sizes). Edit profile and refund requests have since shipped. The original list, in suggested order:

| #   | Gap                                        | Notes                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | ~~Edit profile~~                           | Done (#577)                                                                                                                                                                                                                                                                         |
| 2   | ~~Refund requests~~                        | Done (#578, reworked 2026-12: free bookings cancel, cash refused, server defaults, writes switch)                                                                                                                                                                                   |
| 3   | Push notifications                         | Groundwork done (2026-12): `PushRegistration`, `PUSH_ENABLED = NO`, API `PUSH_APNS_REGISTRATION_ENABLED` (off). Sending needs an APNs key and an APNs transport; see README "Push notifications"                                                                                    |
| 4   | Razorpay / INR checkout                    | Built with the native SDK. QA already has Razorpay test keys: Android completed a QA test payment (ETG-IND-2026-000178, store-listing/play-1.0.0/06). Needs an iOS run on a phone                                                                                                   |
| 5   | Become an organizer                        | Android has it; low priority for the customer app                                                                                                                                                                                                                                   |
| 6   | ~~Discount codes~~                         | Done (2026-12): code field on ticket selection; sent only once the quote accepted it                                                                                                                                                                                                |
| 7   | ~~Ticket end time~~                        | Done (2026-12): tickets carry `endsAt`; current until end + 2 h, else start + 12 h on an older server                                                                                                                                                                               |
| 8   | ~~Booking SMS consent~~                    | Done (2026-12): disclosure + unticked box on mobile sign-up for +1 numbers, and a switch in Profile > Notifications                                                                                                                                                                 |
| 9   | ~~US all-in prices, stock badges~~         | Done (main, merged 2026-12-28): "incl. fees" From line, ticket and seat prices; organizer-set "Only N left" / "Filling fast"                                                                                                                                                        |
| 10  | ~~App version gate~~                       | Done (2026-12-28): GET /public/app-config?platform=ios at launch and on return; full-screen "Please update the app" below the minimum with the kill switch on, dismissible "new version" alert otherwise. Safe by default                                                           |
| 11  | ~~Cancelled shows~~                        | Done (2026-12-28): `showCancellation` on tickets and bookings; no code, "Show cancelled" / "Event cancelled", refund state, no second refund request                                                                                                                                |
| 12  | ~~Online event join link~~                 | Done (2026-12-28): "Join online" card on the booking (https links only)                                                                                                                                                                                                             |
| 13  | ~~Signed-in checkout details~~             | Done (2026-12-28): no email box; a phone-only account books without an email and the server fills it from the account                                                                                                                                                               |
| 14  | ~~Saved events on the account~~            | Done (2026-12-28): signed in, /users/me/saved-events; this phone's hearts merge once at sign-in, as on the website                                                                                                                                                                  |
| 15  | Ticket bundles, add-ons, Apple Wallet pass | Bundles and add-ons are done (same APIs and rules as Android; the server quote sets prices). The Wallet button is built but stays hidden until the server reports Apple passes as configured. Needs `APPLE_PASS_TYPE_ID`, `APPLE_PASS_CERT_PEM` and `APPLE_PASS_KEY_PEM` on the API |
