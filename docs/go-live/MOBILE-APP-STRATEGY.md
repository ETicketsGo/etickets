# Mobile app strategy (2026-12-15)

Two decisions: how to ship iOS, and whether organizers and door staff get an app.

## 1. iOS: ship the existing Expo app, park the SwiftUI app

### What exists

| App                           | State                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/customer-mobile` (Expo) | The Android app in testing on Google Play. Full customer journey: browse, search, seats, checkout (Stripe / Razorpay pages), tickets with QR, refunds, deep links, account deletion, push (needs Firebase/APNs keys). `app.config.ts` already has the iOS bundle id `com.eticketsgo.customer` and associated domains. |
| `apps/customer-ios` (SwiftUI) | Phase 1-3 prototype, 52 Swift files, never built for a device. Booking disabled, PROD sign-in blocked, no push code at all (README "What is real vs mocked").                                                                                                                                                         |

### Recommendation

Build iOS from the Expo app. One codebase means every fix and feature (pricing, push, version
management, deep links) lands on both platforms at once, and one person can maintain it. The
SwiftUI app would need months of work to reach today's Android app, and then every change
twice.

Do not delete `apps/customer-ios`. Mark it archived in its README once the Expo iOS build passes
the checks below; delete it later only if nothing in it is wanted.

### Checks before the first iOS submission (on an iPhone via TestFlight)

| Check                                       | Why / how                                                                                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Build                                       | `eas build -p ios --profile production` runs in Expo's cloud; no Mac is needed to build. An iPhone is needed to test.                            |
| Sign in, register, sign out, delete account | Apple requires in-app account deletion (exists). No Google/Facebook sign-in, so "Sign in with Apple" is not required.                            |
| Payments                                    | Event tickets are real-world services, so Apple's in-app purchase rules do not apply; card/UPI pages are allowed. Test a Stripe test card on QA. |
| Return from payment + universal links       | Needs `APPLE_APP_IDS=<TEAMID>.com.eticketsgo.customer` on customer-web so `/.well-known/apple-app-site-association` lists the app.               |
| Push                                        | APNs key uploaded with `eas credentials` (see `apps/customer-mobile/docs/NOTIFICATIONS.md`). Test foreground, background, closed, tap.           |
| Version management                          | Set the iOS store link and versions in Admin once the app is live.                                                                               |
| Privacy                                     | App Privacy answers in App Store Connect must match the Play Data Safety form (`store-listing/play-1.0.0/02-DATA-SAFETY.md`).                    |
| Screens                                     | iPhone SE and a large iPhone; Dynamic Type at the largest size; VoiceOver on checkout.                                                           |

## 2. Organizers and door staff: no organizer app before launch

### What the Android app does today

The published app is customer-only. It has these screens: welcome, sign-in, register, home,
search, tickets, profile, event, movie, seats, checkout, booking, support, notification
settings, account deletion and "Become an organizer". An organizer or check-in staff member
can sign in with the same account, but sees only the customer screens. The "Become an
organizer" / console link opens the organizer website. There is no role-based navigation, no
scanner, no counter sales and no organizer API use in the app (`apps/customer-mobile/app/**`).

| Organizer / staff task      | In the Android app | In the organizer website on a phone (`apps/organizer-web`)                                                                   |
| --------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Dashboard                   | Missing            | Yes (`/organizer`)                                                                                                           |
| Create and manage events    | Missing            | Yes (`/organizer/events`, `/organizer/events/new`)                                                                           |
| Tickets, inventory, seating | Missing            | Yes (`/organizer/events/[id]/seating`, seat maps)                                                                            |
| Bookings, sales, attendees  | Missing            | Yes (`/organizer/events/[id]/attendees`, reports)                                                                            |
| QR scanning and check-in    | Missing            | Yes, phone camera (native detector or jsQR) plus offline check-in and devices (`/organizer/events/[id]/checkin`, `/devices`) |
| Counter sales               | Missing            | Yes (`/organizer/counter`)                                                                                                   |
| Refunds and cancellations   | Missing            | Yes (`/organizer/refunds`, event cancel)                                                                                     |
| Reports and payouts         | Missing            | Yes (`/organizer/events/[id]/reports`, `/organizer/payouts`)                                                                 |
| Staff management            | Missing            | Yes (`/organizer/team`, roles ORGANIZER_OWNER, ORGANIZER_MANAGER, CHECKIN_STAFF)                                             |

The organizer website can be installed on a phone's home screen (it has a web manifest), so
staff can open the scanner like an app.

### Recommendation

- **Now:** do not add organizer screens to the customer app, and do not publish a second app.
  The organizer website already does every task above on a phone. Make it easy to find: an
  "Open organizer console" link for organizer accounts in the app profile (exists), and a short
  "Add the scanner to your home screen" help page for door staff.
- **Later, if door scanning on the web proves too slow or unreliable** (real-scanner test, matrix
  row CHK-06): publish a small separate **ETicketsGo Organizer** app from the same Expo codebase
  and shared packages, starting with check-in only. A separate app is better than a mode inside
  the customer app because:
  - customers never see staff screens or camera permission prompts meant for staff;
  - store listings, reviews and release timing stay separate (a door-day fix does not wait on a
    customer release);
  - staff phones at the door can be locked to one app.
    This is the pattern Eventbrite (Eventbrite Organizer) and Ticket Tailor (Box Office app) use.
