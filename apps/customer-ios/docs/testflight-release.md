# TestFlight and App Store release

What stands between the native app on `main` and a TestFlight build, who does each step, and the
order. Nothing here is done by an automated session without the owner's explicit approval:
uploading, submitting and enabling production are owner decisions.

## Status (2026-12-12)

| Area                  | State                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Code on `main`        | Native SwiftUI app, caught up with the API/web/Android changes to #765 (lost-reply renewal, sell during the event, online events, payments not ready, boxes sold whole, sectioned venues, refunds). Unit and simulator UI suites pass |
| Prod build            | Compiles unsigned. Bundle ID `com.eticketsgo.customer`. All production switches `NO`                               |
| Signing               | **Blocked**: no Apple Developer membership or Team ID on the build Mac                                             |
| QA deploy of `main`   | **Blocked**: `RAILWAY_TOKEN_QA` is rejected as invalid ("Invalid RAILWAY_TOKEN"). QA still runs its previous build |
| Live QA certification | Passed: sign-in, history and tickets, refresh, logout, account deletion, holds                                     |
| Live QA certification | Waiting: Stripe test payment, ticket confirmation and check-in (see below)                                         |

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

- **Privacy "nutrition label":** must match `ETicketsGo/Resources/PrivacyInfo.xcprivacy`.
  - Collected, linked to the user and used only for app functionality: name, email address, phone number, user ID, purchase history, and customer support (the reason typed with a refund request).
  - "Country of residence" (Edit profile) is a self-declared profile choice, not device location. It was judged not to be Location data; review this if the owner disagrees.
  - No tracking.
  - Card details are entered on the provider's page, never in the app.
- **URLs:**
  - Support: `https://eticketsgo.com/help`
  - Privacy policy: `https://eticketsgo.com/privacy`
- **Account deletion (Guideline 5.1.1(v)):** in the app under Profile > Delete account.
- **App Review:**
  - Provide a demo customer account. The account must have **no** organization, because deleting a sole organization owner's account is refused.
  - Notes should say that payments are made on Stripe's hosted page.
  - Notes should say that tickets are for in-person events (guideline 3.1.3(e)). Paid tickets to online events aren't sold in the app, and free registration is allowed (see [app-store-payments.md](app-store-payments.md)).
  - If the build is submitted with `ALLOW_BOOKING_WRITES = NO`, booking shows "isn't available in the app yet". Expect questions under 2.1/4.2, or enable booking for review.
- **Compliance audit (2026-12-12):** see "App Store compliance checklist" below.
- **Export compliance:** answered in the build (`ITSAppUsesNonExemptEncryption = NO`, HTTPS only).
- **Media:** screenshots for 6.9" and 6.5" iPhone, plus the 1024px app icon (already in the asset catalog).

## 3. Signed archive (engineer, after section 1)

```sh
cd apps/customer-ios
xcodebuild archive -project ETicketsGo.xcodeproj -scheme "ETicketsGo Prod" -configuration Prod \
  -destination 'generic/platform=iOS' -archivePath build/ETicketsGo.xcarchive -allowProvisioningUpdates
```

Check the archive before anything leaves the Mac:

- the bundle ID
- the `associated-domains` entitlement (`applinks:eticketsgo.com`)
- all four production switches still `NO` in `Info.plist`

**Uploading to TestFlight needs the owner's explicit approval.**

## 4. Production enablement (owner decision, per switch)

All of these are `NO` in `Config/Prod.xcconfig`, and a unit test fails if any of them changes.

| Switch                                     | Turns on                                           | Prerequisite                                                                         |
| ------------------------------------------ | -------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `ALLOW_MUTATIONS` + `PROD_LAUNCH_APPROVED` | Sign-in, sign-up and account deletion for everyone | Launch approval. Both must be `YES`; either alone does nothing                       |
| `ALLOW_BOOKING_WRITES`                     | Holds and cancellations                            | The above, plus a decision to sell                                                   |
| `NATIVE_CHECKOUT`                          | Opening Stripe's hosted page from the app          | Live Stripe and Connect activated (docs/ops/PRODUCTION-READINESS-2026-10.md, item 8) |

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

| Item | Guideline | State |
| --- | --- | --- |
| Account deletion | 5.1.1(v) | ✅ Profile > Delete account. It explains the consequences (as Android does) and asks for "DELETE" typed to confirm. It needs no password, so phone-only accounts can delete too. It names the account being deleted |
| Payments for in-person tickets | 3.1.3(e) | ✅ Stripe/Razorpay, no IAP |
| Online events | 3.1.3(d), 3.1.1(a) | ✅ Paid tickets aren't sold, prices are hidden, and there's no steering link. Free tickets are allowed. HYBRID is an owner/legal decision ([app-store-payments.md](app-store-payments.md)) |
| Sign in with Apple | 4.8 | Not required: own email/password and phone OTP only, no third-party login |
| Privacy policy in the app | 5.1.1(i) | ✅ Profile > Support, and on the sign-in sheet (terms and privacy links) |
| Privacy manifest | — | ✅ `PrivacyInfo.xcprivacy`: no tracking. Required-reason API: only `UserDefaults` (CA92.1, the app's own preferences). No file timestamps, system uptime or disk space APIs (grepped). Customer support added for refund reasons |
| Usage strings | 5.1.1 | None needed: no camera, photos, location, contacts, calendar, notifications or Face ID |
| Export compliance | — | `ITSAppUsesNonExemptEncryption = NO` (HTTPS and Keychain only) |
| Placeholder features | 2.1 | ✅ "Soon" rows removed. Diagnostics ("Environment / Server / Writes") hidden in Prod; Prod shows the version only |
| Other platforms and "beta/test" wording | 2.3.10 | ✅ No user-facing "Android", "beta" or "TestFlight". "Test payment provider" exists only in the MOCK build's simulated checkout. "Test event" is the API's QA-only content label (null in production). "in this build" booking messages reworded |
| Debug features | 2.3.1 | ✅ Every `-ETG…` launch argument is inside `#if DEBUG`; the Prod configuration doesn't define `DEBUG`. MOCK sample credentials show only when `environment == .mock` |
| Demo account | 2.1 | Owner: provide a QA/Prod customer account with no organization (a sole organizer owner can't delete) |
| Minimum functionality | 4.2 | Native app with discovery, seat maps, tickets, offline wallet and receipts. Booking must be enabled at submission (see above) |

## 7. Feature gaps against Android

Superseded by [feature-parity.md](feature-parity.md) (Web × Android × iOS, with sizes). Edit profile and refund requests have since shipped. The original list, in suggested order:

| #   | Gap                     | Notes                                                                                                  |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------------ |
| 1   | ~~Edit profile~~        | Done (#577)                                                                                            |
| 2   | ~~Refund requests~~     | Done (#578, reworked 2026-12: free bookings cancel, cash refused, server defaults, writes switch)       |
| 3   | Push notifications      | APNs needs the Team ID and an APNs key; the server already sends to Expo tokens. Needs an API decision |
| 4   | Razorpay / INR checkout | Needs a server-hosted page or the native SDK (phase-3-checkout-design.md §10-A)                        |
| 5   | Become an organizer     | Android has it; low priority for the customer app                                                      |
| 6   | Discount codes          | Android has a code field at checkout; iOS always sends `couponCode: null`. `Quote.Coupon` already decodes |
| 7   | Ticket end time         | Tickets carry no session `endsAt`; "ended" is 12 h after the start. Sessions longer than that need the API to add `endsAt` to the ticket |
| 8   | Booking SMS consent     | Web shows the disclosure and sends `smsConsent`; iOS phone sign-in doesn't, so those buyers get no booking texts |
