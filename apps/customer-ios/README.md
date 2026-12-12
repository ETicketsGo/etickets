# ETicketsGo — native iOS customer app (Phase 1 foundation)

Native SwiftUI app (no WebView), iOS 17+, Swift 6 language mode with strict concurrency. One
third-party package, approved by the owner: the official Razorpay iOS SDK
(`https://github.com/razorpay/razorpay-pod`, exact version 1.5.9, product `RazorpayCheckout`), used
only for INR checkout (see "Razorpay (INR) checkout" below). It sits beside the Expo app in `apps/customer-mobile`, which is unchanged.

## Run it

```sh
open apps/customer-ios/ETicketsGo.xcodeproj      # scheme "ETicketsGo" (MOCK) → Run
# or from the command line:
xcodebuild -project apps/customer-ios/ETicketsGo.xcodeproj -scheme ETicketsGo \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' test
```

There's no `package.json` here, so npm and Turbo don't treat this folder as a workspace.

## Environments

| Build configuration | Scheme                | Data                                                    | Writes                          | Bundle id                                   |
| ------------------- | --------------------- | ------------------------------------------------------- | ------------------------------- | ------------------------------------------- |
| **Mock** (default)  | `ETicketsGo` Run/Test | Bundled JSON in `Resources/MockData`, no network at all | Blocked                         | `com.eticketsgo.customer.native.mock`       |
| **QA**              | `ETicketsGo QA`       | `https://api-qa.eticketsgo.com/api`                     | Allowed (none exist in Phase 1) | `…native.qa`                                |
| **Prod**            | `ETicketsGo` Archive  | `https://api.eticketsgo.com/api`                        | **Always blocked in Phase 1**   | `…native` (placeholder, see open decisions) |

The values live in `Config/*.xcconfig`, pass through `Config/Info.plist`, and are read by
`AppConfiguration`. If a value is missing or isn't an `https` URL, the app falls back to MOCK.

`AppConfiguration.permits(_:)` refuses every non-GET request in PROD, whatever the xcconfig says.
`APIClient` checks this before it builds a request, and a unit test proves nothing gets sent.

The config files contain no secrets: the API hosts are public, and no keys or tokens are stored.

## Structure

```
apps/customer-ios/
├── ETicketsGo.xcodeproj        hand-written; folder-synchronised groups (Xcode 16+), so new
│                               files under ETicketsGo/ and ETicketsGoTests/ need no project edits
├── Config/                     Base / Mock / QA / Prod .xcconfig + Info.plist keys
├── ETicketsGo/
│   ├── App/                    @main, AppContainer (composition root), tabs + Route navigation
│   ├── Core/
│   │   ├── Config/             AppConfiguration, environment + write policy
│   │   ├── Networking/         APIClient (transport, errors, bearer, correlation id), CustomerAPI endpoints
│   │   ├── Models/             wire models (= API contract) and display formatting
│   │   └── Data/               repository protocols; Remote* (QA/PROD) and Mock* implementations
│   ├── DesignSystem/           tokens (colour, type, spacing, radius), buttons, chips, cards, states
│   ├── Features/               Home, Explore, Movies (+ movie detail/showtimes), EventDetail,
│   │                           Tickets (list + ticket code), Profile — each view + @Observable view model
│   └── Resources/              Assets (app icon, accent), MockData/*.json
├── ETicketsGoTests/            Swift Testing: configuration, APIClient, models/fixtures, view models
└── docs/screenshots/           simulator captures
```

**Architecture**

- **Feature MVVM.** Views own a `@MainActor @Observable` view model. Every view model exposes its data as `Loadable<Value>` (idle / loading / loaded / failed), and `LoadableView` renders those states the same way on every screen.
- **Repositories.** View models depend only on the `CatalogRepository`, `TicketsRepository` and `AccountRepository` protocols. `AppContainer` picks Mock or Remote implementations once, from the build's environment. Replacing mocks with NestJS means changing nothing above the repository layer.
- **Wire models are the contract.**
  - Field names and optionality match the API, cross-checked against the zod schemas the Expo app validates with.
  - Mock fixtures are written in the same wire format and decoded with the same decoder (`JSONDecoder.etg`). A fixture that drifts from the contract fails the same way a live response would.
- **Server-authoritative.** The app shows prices, availability and ticket validity; it never computes them.
  - Prices shown are from the API. Booking is disabled in Phase 1.
  - Ticket codes come only from the server-rendered `qrDataUrl`. The app never builds a QR from `qrToken`, because `tickets.service.ts` decides what is presentable (our token, a vendor barcode, or nothing).
- **Design system.** Colours mirror the storefront's "Luxury Editorial" palette in `packages/design-tokens/src/brand.css`: ivory, ink and gold, with the stage tone for dark mode. Corner radii are 10 for controls and 16 for cards. Type uses Dynamic Type text styles. The app icon is the storefront's "E." mark.
- **Accessibility.**
  - Dynamic Type on all text.
  - Cards and rows are combined into single VoiceOver elements, with hints on them.
  - Headers are marked as headers, and decorative art is hidden from VoiceOver.
  - Selected chips carry the selected trait.
  - Tap targets are at least 44pt (chips, steppers, rows); buttons are 50pt. Seat-map seats (26pt) are the exception, each with a VoiceOver label and value.
  - Light and dark mode are both supported.
- **Debug-only launch arguments.** `-ETGTab movies` and `-ETGEvent <slug>` open a screen at launch. They're used for screenshots and compiled out of PROD.

## What is real vs mocked (Phase 1)

| Area                                                                                                                   | Status                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Six screens, navigation, design system, states, previews                                                               | **Implemented**, running on the simulator against MOCK                                                                                                                                                                                             |
| Networking layer: URL building, `/api` prefix, bearer header, `x-correlation-id`, error-body mapping, PROD write guard | **Implemented and unit-tested** with a stub transport                                                                                                                                                                                              |
| Remote repositories for discovery, events, event detail, movie shows, tickets, `/auth/me`                              | **Implemented, not yet run against a live server**. The QA build compiles, but no QA request has been run from this app                                                                                                                            |
| Data shown in MOCK                                                                                                     | **Mocked**: fictional events, venues, people and tickets. Ticket QR images encode `MOCK.<serial>`, which is not a valid ticket                                                                                                                     |
| Search and category filtering in MOCK                                                                                  | **Mocked** locally. Real filtering is the server's                                                                                                                                                                                                 |
| Sign-in, token storage, refresh, sign-out (Phase 2A)                                                                   | **Implemented and unit-tested.** The MOCK adapter runs on the simulator. The QA adapter is tested against a stub transport but **not yet against QA**, because the QA test-account allowlist is empty until it's approved. PROD sign-in is blocked |
| Booking, holds, checkout, payment                                                                                      | **Not implemented** (out of scope). The button is disabled                                                                                                                                                                                         |

## API contract inventory (verified in apps/api)

All endpoints sit under the global prefix `/api` (`apps/api/src/main.ts`). There is no URI or header versioning and no success envelope.

- **Errors** come back as `{ code, message, details, correlationId }` from `common/all-exceptions.filter.ts`.
- **Lists** are paginated as `{ data, meta: { page, pageSize, total, totalPages } }`, with `page` and `pageSize` (1–100) as query parameters.
- **Money** is integer `*Minor` amounts plus a `currency` code. **Dates** are ISO-8601.

| Used by this app  | Method / path                                                                                   | Auth   | Source                                 |
| ----------------- | ----------------------------------------------------------------------------------------------- | ------ | -------------------------------------- |
| Home, Movies list | GET `/public/discovery` (`city`, `country`)                                                     | public | `discovery/discovery.controller.ts:18` |
| Explore           | GET `/public/events` (`q`, `category`, `city`, `page`, `pageSize`, dates…)                      | public | `events/events.controller.ts:441`      |
| Event detail      | GET `/public/events/:slug`                                                                      | public | `events.controller.ts:502`             |
| Event images      | GET `/public/events/:id/images/:imageId/:variant` (paths come in `imagePath` / `imageVariants`) | public | `events.controller.ts:520-555`         |
| Movie showtimes   | GET `/public/movies/:slug/shows` (`city`, `country`, `from`, `to`, `limit`)                     | public | `movies/movies.controller.ts:188`      |
| My Tickets        | GET `/tickets`                                                                                  | bearer | `tickets/tickets.controller.ts:12`     |
| Profile           | GET `/auth/me`                                                                                  | bearer | `auth/auth.controller.ts:215`          |

Other endpoints Phase 2 needs:

- **Auth**
  - POST `/auth/login`, `/auth/register`, `/auth/refresh` and `/auth/logout`. These return `{accessToken, refreshToken}`; the access token lives 15 min and the refresh token 30 days, and refresh tokens rotate.
  - Phone OTP: `/auth/phone/request-code` and `/auth/phone/verify`.
- **Catalog**
  - GET `/public/shows/:sessionId/seats`.
  - GET `/public/categories`.
  - GET `/public/location/resolve`.
  - GET `/public/movies/:slug`.
- **Bookings and tickets**
  - GET `/bookings` and `/bookings/:id`.
  - GET `/tickets/:id`.
- **Booking and payment**
  - POST `/bookings/quote`.
  - POST `/bookings`, with an `idempotency-key` header.
  - POST `/bookings/:id/pay`, `/extend-hold` and `/cancel`.
  - The guest booking routes.
- **Profile and notifications**
  - GET and PATCH `/users/me`.
  - DELETE `/users/me`.
  - `/me/notification-preferences`.
  - POST `/users/me/devices`, which accepts `provider: apns` only while the API's `PUSH_APNS_REGISTRATION_ENABLED` is on (see "Push notifications").

## Outstanding integration dependencies

1. **Venue time zone. Corrected after investigation.** The API does send zones: `venue.timezone` on event cards, `timeZone` on event detail and on each session, `timezone` on tickets, and `cinema.timezone` on movie shows. The app now shows every time in the venue's zone and names the zone when it differs from the device's. One gap is left: shows with no cinema carry no zone (see `docs/api-contract-proposals.md`).
2. **`qrToken` can be null.** `tickets.service.ts` withholds it from viewers who may not present a ticket, such as a buyer who transferred it away. The native model treats it as optional. The Expo app's schema does not, so one such ticket empties its whole wallet (see `docs/api-contract-proposals.md`).
3. **GET `/public/movies`.** It is now confirmed: a plain array of at most 60 items, the same shape as discovery's `nowShowing`, plus `rating` and `contentLabel`. Moving the Movies tab onto it, so it can filter by city, genre and search, is Phase 2.
4. **QA availability.** The Railway QA environment is reported to be unreliable. The QA scheme hasn't been exercised end to end from this app.
5. **Open decisions.**
   - The production bundle id: take over `com.eticketsgo.customer` from the Expo app, or ship a new one.
   - The Apple Developer team and signing.
   - Whether to bundle Inter to match the web's typeface, or stay on SF Pro.
6. **`apps/customer-mobile/docs/API-INTEGRATION.md` is out of date.** It lists forgot-password, account deletion and guest claim as gaps, but all three exist.

## Phase 2A: authentication

**Contract** (audited in `apps/api/src/auth/auth.controller.ts` and `packages/validation/src/auth.ts`)

- **Email sign-in and sign-up.** `POST /auth/login` takes `{email, password}`. `POST /auth/register` takes `{email, password, fullName, phone?, smsConsent?, country?}`. Both return `{accessToken, refreshToken}`. A back-office account that must pass MFA gets `{mfaRequired, challengeToken, methods}` instead, and the app refuses it.
- **Phone OTP.** `POST /auth/phone/request-code` takes `{phone}`, which must include the country code. `POST /auth/phone/verify` takes `{phone, code: 6 digits, fullName?}` and returns the token pair plus `isNewAccount`.
- **Refresh and sign-out.** `POST /auth/refresh` takes `{refreshToken}` and rotates it; replaying a used token burns the whole token family. `POST /auth/logout` takes `{refreshToken}` and revokes it. `GET /auth/me` needs the bearer token.
- **Errors.**
  - A wrong password is a 401 `INVALID_CREDENTIALS`.
  - A bad refresh token is a 401 `INVALID_REFRESH_TOKEN`.
  - Validation errors are a 400 `VALIDATION_FAILED` with `details.fields`.
  - All auth routes are rate-limited (429).
- **Passwords.** Strength is judged by the server (`password-policy.ts`, minimum 10 characters). The app checks only that a request is well-formed and shows the server's own messages.

**How it works in the app**

| Piece                                   | File                              | What it does                                                                                                                                        |
| --------------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KeychainTokenStore`                    | `Core/Auth/TokenStore.swift`      | One Keychain item per environment. `AfterFirstUnlockThisDeviceOnly`, not synchronised, so no iCloud copy and no backup or restore to another device |
| `FreshInstallGuard`                     | same                              | Clears a session the Keychain kept from a previous install                                                                                          |
| `AuthSession` (actor)                   | `Core/Auth/AuthSession.swift`     | Holds the session, does one refresh at a time, and clears tokens only when the server rejects them                                                  |
| `APIClient`                             | `Core/Networking/APIClient.swift` | On a 401, refreshes once and retries once. Auth requests never carry a bearer token                                                                 |
| `RemoteAuthService` / `MockAuthService` | `Core/Auth/AuthService.swift`     | QA/PROD and MOCK adapters with the same API                                                                                                         |
| `AuthStore`                             | `Core/Auth/AuthStore.swift`       | The observable signed-in state for the UI; reacts when a session expires                                                                            |
| `SignInView`                            | `Features/Auth/SignInView.swift`  | Email sign-in and sign-up, mobile OTP, per-field server errors, AutoFill content types                                                              |

**Session behaviour**

- **One refresh at a time.** Concurrent 401s share a single refresh.
- **Expired sessions end cleanly.** If the refresh is rejected, the tokens are cleared and the UI says the session ended.
- **Offline keeps the session.** If the refresh fails on the network, the tokens are kept.
- **Sign-out always signs out.** It revokes the token on the server when it can, and always ends the local session, even offline.

**Write policy**

- **MOCK:** no network.
- **QA:** sign-in, sign-up, OTP and any later writes are allowed only for the exact identities in `QA_TEST_ACCOUNTS`: approved email addresses or E.164 numbers, with no wildcards. The real list goes in the git-ignored `Config/QA.local.xcconfig`, so test accounts stay out of source control. The committed default is empty, so nobody can sign in to QA.
- **PROD:** every non-GET request is refused, including sign-in, before anything is sent.

**MOCK credentials:** `demo.customer@example.com` / `Tickets-Demo-2026`; the mobile code is `123456`. On mobile sign-up, `+15550100000` already has an account (to see that notice). The sign-in sheet shows these in MOCK builds only.

**Debug-only launch arguments** (compiled out of PROD): `-ETGSignIn` opens the sign-in sheet, and `-ETGMockSignedIn` starts MOCK signed in.

**Not in 2A:**

- Forgot and reset password (the routes exist).
- Attaching a phone to an existing account.
- Apple sign-in.
- MFA.
- Biometric unlock.

## Phase 2B (local, in progress)

| Area                                             | Status                                                                                                                                                                                                                           |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discovery, event detail and movie-show contracts | **Verified against recorded QA responses** (`ETicketsGoTests/Fixtures`, `docs/recording-fixtures.md`). Show times fall back to `venue.timezone` (PR #462) where there's no cinema                                                |
| Booking history and booking detail               | `GET /bookings`, `GET /bookings/:id`. Linked from Profile. MOCK only so far                                                                                                                                                      |
| Ticket detail                                    | `GET /tickets/:id` when the ticket is opened. If that fails, the saved copy is shown and labelled as such                                                                                                                        |
| Server-issued QR                                 | Shown only when the server lets this viewer present the ticket (`qrToken` present and non-empty). Transferred tickets and vendor barcodes that aren't QR get an explanation instead of a code. The app never draws a code itself |
| Offline read-only tickets                        | `FileOfflineTicketStore` (details below). Used when the server can't be reached, with an "offline" notice                                                                                                                        |
| QA validation of the signed-in endpoints         | **Blocked.** Needs an approved QA test account and stable QA                                                                                                                                                                     |

**How the offline ticket store works**

- **What's saved:** upcoming tickets only, with no signed token. It keeps the server-rendered image and whether the ticket could be presented.
- **Where:** one file per user, named by a hash of the user ID, with complete file protection and excluded from backups.
- **Expiry and clearing:** a copy older than 7 days isn't shown. Everything is cleared on sign-out and when the server ends the session.
- **When a ticket stops being current:** `OfflineTicketPolicy.currentUntil` decides Upcoming vs Past, the code screen's "ended" state and what is kept offline. It is the session's `endsAt` + 2 h when the server sends it (tickets.service.ts, Dec 2026), otherwise `startsAt` + 12 h (an older server, or a copy saved before `endsAt` existed). An end before the start is ignored.

## Texts about bookings (SMS consent)

As on the website (`apps/customer-web/components/sms-consent-text.tsx`). Texts to a US or Canadian number need the person's own agreement (`notifications/policy/sms-consent.ts`); India never asks.

- **Mobile sign-up** ("New here? Create an account" on the Mobile tab): asks for a name and, for a `+1` number only, shows the A2P-registered disclosure word for word with an **unticked** box, plus the Terms and Privacy links. Only a tick sends `smsConsent: true, country: "US"` on `POST /auth/phone/verify`; otherwise neither key is sent (the server refuses `false`). Sign-in never asks. A tick is cleared when the number stops being `+1` or the form switches to sign-in. The website asks when its country picker says United States; the app has no picker, so it asks for every `+1`, the same numbers the server needs consent for.
- **Existing account:** if the number already had one, the server signs into it and applies nothing; the app says so, including that a ticked box changed nothing.
- **Profile > Notifications:** "SMS about my bookings", shown only when `GET /me/notification-preferences` says `destinations.smsConsentRequired`. The state is `sms:transactional` from `GET /me/marketing-consent` (the server answers for the current verified number; a marketing `sms` grant never counts). Changing it is `PUT /me/marketing-consent {channel: "sms:transactional", granted, country: "US"}`, and the switch shows the server's answer. It can't be turned on without a verified number. PROD writes stay blocked by the usual write policy.

## Push notifications (groundwork, off)

Nothing is asked or registered while `PUSH_ENABLED = NO`, which every committed xcconfig sets. Profile > Notifications says plainly that push isn't available yet.

- **App:** `Core/Push/PushRegistration.swift`. Permission is requested only from the "Turn on notifications" button, and only after `GET /capabilities` says `apnsRegistration: true`. Then `registerForRemoteNotifications`, and the token goes to `POST /users/me/devices {token, provider: "apns", platform: "ios", …}`. The returned device id is kept per environment. Sign-out calls `DELETE /users/me/devices/:id` while the session still works; expiry and account deletion forget the device locally (deletion removes it on the server). At launch, a phone that was turned on registers again, because APNs tokens can change.
- **API:** `PUSH_APNS_REGISTRATION_ENABLED` (default off). While off, an `apns` registration gets 409 `PUSH_PROVIDER_NOT_ENABLED` and nothing is stored. Even when on, APNs tokens are never handed to a transport, because none speaks APNs yet. Expo/Android is unchanged.

**What the owner must do before push can work:**

1. Join the paid Apple Developer Program and set the Team ID (`Config/Signing.local.xcconfig`).
2. Turn on the **Push Notifications** capability for each App ID (`…native.qa`, and the production id once that's decided).
3. Add `aps-environment` to `Config/ETicketsGo.entitlements` (`development` for QA, `production` for release). Do this in the same change that sets `PUSH_ENABLED = YES` for that configuration; a unit test currently checks that both stay off.
4. Create an APNs auth key (.p8) and note its Key ID and Team ID. Store it only in the server's secret store, never in the repo.
5. On the API, add an APNs transport that reads those secrets and sends to `provider = 'apns'` rows (remove the `provider: { not: 'apns' }` filter in `PushChannel`). Then set `PUSH_APNS_REGISTRATION_ENABLED=true` per environment, QA first. The transport **must delete a device row when APNs answers 410 `Unregistered`**: when a session expires the app can't call the API, so it unregisters the phone from APNs instead, and the 410 is what retires that row (otherwise the previous account's notifications would keep targeting this phone).

## Phase 3 (local): booking and checkout handoff

Built on the backend's own contracts (`docs/phase-3-checkout-design.md`). The app sends the
customer's choices and shows the server's answers. It computes **no** prices, fees, taxes or
availability, and issues nothing.

| Journey                                                                                                  | QA (real API)                         | MOCK                       |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------- | -------------------------- |
| City choice: `GET /public/location/cities`, with `city` passed to discovery and Explore                  | ✅ verified in the simulator          | ✅                         |
| Ticket selection and the live server quote (`POST /bookings/quote`, which is side-effect free)           | ✅ verified: real quote, nothing held | ✅                         |
| Reserved seating (`GET /public/shows/:id/seats`, `view: seats`)                                          | ✅ verified: real seat map and quote  | ✅                         |
| Reserve, i.e. create a hold (`POST /bookings` with `idempotency-key`)                                    | ⛔ off (`ALLOW_BOOKING_WRITES = NO`)  | ✅ simulated               |
| Hold countdown from `holdExpiresAt`, expiry, release (`/cancel`)                                         | ⛔ off                                | ✅ simulated               |
| Pay handoff (`POST /bookings/:id/pay`): hosted page via `ASWebAuthenticationSession`                     | ⛔ off                                | ✅ simulated provider page |
| Confirmation by polling `GET /bookings/:id` (bounded schedule; returning from the provider is not proof) | ⛔ off                                | ✅ simulated webhook delay |
| Resume an interrupted checkout from booking history                                                      | —                                     | ✅                         |

**Still missing for real checkout** (the smallest changes, none made here):

1. **Razorpay (INR) on QA.** The native SDK path is built (below) but has not been run against QA: it needs Razorpay **test-mode** keys on the QA API, its webhook registered, and `ALLOW_BOOKING_WRITES` + `NATIVE_CHECKOUT` turned on in a local QA build with an approved test account.
2. **Returning to the app.** Add an `apple-app-site-association` file on customer-web, plus universal links for the Stripe success/cancel pages and the Razorpay callback, so the payment session closes itself.
3. **Approval to write to QA:** set `ALLOW_BOOKING_WRITES` (with an approved test account) before any QA hold or payment.

**Razorpay (INR) checkout** (mirrors the Android app, `apps/customer-mobile/src/features/checkout/api.ts`):

1. `POST /bookings/:id/pay`. The **server** picks the provider from the booking's currency (`routeProviderForBooking`, `packages/shared-types/src/marketplace.ts`): INR goes to Razorpay when the API has `RAZORPAY_KEY_ID`, USD/CAD to Stripe. The app sends nothing about the device's locale or location.
2. For INR the answer carries a `razorpay` order block. `PaymentHandoff.from` maps it to `.razorpay(RazorpayCheckoutRequest)`, only if the build's native-checkout switch is on.
3. `CheckoutViewModel` opens Checkout through `RazorpayCheckoutPresenting`: the official SDK (`RazorpaySDKPresenter`) in QA and PROD, `SimulatedRazorpayPresenter` in MOCK. Options come only from the server: public key id, order id, amount, currency, prefill, and `timeout` = the server's `timeoutSeconds` (hold left less 30 s), so Checkout closes before the seats are released.
4. On success the signed response goes to `POST /bookings/:id/payments/razorpay/verify`. That call is an integrity check that records the attempt; a failure there is not a failed payment.
5. The booking is CONFIRMED only when `GET /bookings/:id` says so (the signed webhook). A closed or failed Checkout gets the short check, then "Payment not completed". A payment that reaches the server after the hold ended shows the server's `latePayment` account (received, refund started, refund complete, delayed), never "Nothing was charged".

The key id, order, payment id and signature are never logged; the request and proof types redact themselves when printed.

**Debug-only MOCK flags:**

- `-ETGMockHoldSeconds N` sets a short hold.
- `-ETGMockRazorpayOff` simulates an API without Razorpay keys: INR bookings get the hosted mock page instead of Razorpay Checkout.
- `-ETGMockFailFirst` makes the first catalog call fail.
- `-ETGMockOfflineAfterFirstLoad` simulates the wallet going offline.

## Phase 2 plan

1. **Auth.** Done in 2A (above). Still to do: forgot and reset password, phone attach, and Sign in with Apple, which needs backend support.
2. **Live data on QA.** Run the Remote repositories against QA, then add contract tests that decode recorded QA responses.
   - Pass `city` to discovery.
   - Add pagination to Explore.
   - Load event images through `imageVariants`.
3. **Tickets.**
   - Offline cache with a 7-day limit, keyed per user, matching the Expo app's `etg.tickets.v1.<userId>`.
   - Screen brightness boost on the code view, restored when the app goes to the background.
   - Ticket detail via `/tickets/:id`.
   - Apple Wallet via `/wallet/passes`.
4. **Booking (QA only).**
   - Session picker, then seat map (`/public/shows/:id/seats`), then the server quote (`/bookings/quote`), then a hold via `POST /bookings` with an idempotency key, with a hold countdown.
   - Payment through the provider's hosted flow (`clientActionUrl`), then confirmation.
   - The PROD write guard is lifted only by an explicit, reviewed change.
5. **Platform.** APNs registration (groundwork done, off; see "Push notifications"), universal links for `eticketsgo.com/events/:slug`, Sentry or crash reporting, and a privacy manifest.
6. **Quality.**
   - UI tests (XCUITest) for the main journeys.
   - Snapshot checks of the design system in light, dark and large type.
   - CI running `xcodebuild test` on macOS runners.
