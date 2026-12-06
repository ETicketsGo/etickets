# Data safety form: ETicketsGo 1.0.0 (versionCode 14)

Answers for Play Console > Policy > App content > Data safety, for this exact build.

## How these answers were established (2026-12-05)

- **Release manifest and bundle** (bundletool on the vc11, vc12, vc13 and vc14 AABs; identical permissions): permissions, activities,
  embedded config (`env: production`, Sentry DSN empty, push off), no AD_ID permission.
- **What the app sends to our API** (`apps/customer-mobile/src`): sign-up and sign-in,
  bookings (buyer name and email), payment start and Razorpay verification, cancellations,
  refund requests (reason), support messages, sign-out, account deletion.
- **SDKs in the build**: Razorpay Android SDK (in-app payment screens), Google Play services
  (pulled in by Razorpay and Play Integrity), Expo modules, Sentry (present but inactive: no
  DSN), expo-notifications (present but inactive: no Firebase config).
- **Live policies**: https://www.eticketsgo.com/privacy (updated 2026-10-25) and
  https://www.eticketsgo.com/delete-account. Both match the answers below.
- **Google's definitions** (Play Console Help 10787469): data an SDK sends off the device
  counts as the app collecting it. Data sent to a **service provider** that processes it on
  our behalf (Razorpay, Stripe, hosting, email) is **not "sharing"**.

Re-check before submitting: Razorpay's own Google data safety guidance for its Android SDK
(razorpay.com/docs/payments/payment-gateway/android-integration/standard/google-data-safety).
If it lists a type that is missing below, add it as "collected, not shared".

## Section 1: Data collection and security

| Question                                                              | Answer                                                                                          |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Does your app collect or share any of the required user data types?   | **Yes**                                                                                         |
| Is all of the user data collected by your app encrypted in transit?   | **Yes** (HTTPS only; cleartext traffic is off; Razorpay uses TLS)                               |
| Do you provide a way for users to request that their data is deleted? | **Yes**: in the app (Account > Delete account) and at https://www.eticketsgo.com/delete-account |

## Section 2: Data types

"Shared" = given to a third party that is not acting for us. Event organizers are third
parties: they receive the attendee details and orders for their own event so they can run
it. (Google also exempts transfers the user starts and expects; declaring the organizer
share is the conservative answer.)

| Category                 | Data type                    | Collected                                                                                        | Shared                                                             | Optional?                                                     | Purposes                                                                                     |
| ------------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Personal info            | Name                         | Yes                                                                                              | **Yes**: event organizers                                          | Required                                                      | App functionality; Account management                                                        |
| Personal info            | Email address                | Yes                                                                                              | **Yes**: event organizers                                          | Required                                                      | App functionality; Account management; Developer communications (booking and account emails) |
| Personal info            | Phone number                 | Yes                                                                                              | No                                                                 | **Optional** (mobile sign-in, or typed on the payment screen) | App functionality; Account management                                                        |
| Personal info            | User IDs                     | Yes (account ID)                                                                                 | No                                                                 | Required                                                      | App functionality; Account management                                                        |
| Financial info           | User payment info            | Yes, **by the Razorpay SDK** on its own screens. ETicketsGo never receives card numbers or CVV   | No (service provider)                                              | Required to pay                                               | App functionality; Fraud prevention, security and compliance                                 |
| Financial info           | Purchase history             | Yes                                                                                              | **Yes**: the organizer of that event                               | Required                                                      | App functionality                                                                            |
| Location                 | Approximate location         | Yes: the city is estimated on our server from the network (IP) address. GPS is never used        | No                                                                 | Required                                                      | App functionality (what is on nearby)                                                        |
| Messages                 | Other in-app messages        | No                                                                                               | -                                                                  | -                                                             | -                                                                                            |
| App activity             | Other user-generated content | Yes: refund reasons, cancellation notes and support messages                                     | **Yes**: refund reasons and cancellation notes go to the organizer | Optional                                                      | App functionality (support, refunds)                                                         |
| App activity             | In-app search history        | Yes: search words are sent to our server to find events (they can appear in server request logs) | No                                                                 | Optional                                                      | App functionality                                                                            |
| App activity             | Installed apps               | Yes, **by the Razorpay SDK**, only to find UPI payment apps                                      | No (service provider)                                              | Required to pay by UPI                                        | App functionality                                                                            |
| App activity             | App interactions             | Yes, **by the Razorpay SDK** on its payment screens                                              | No (service provider)                                              | Required to pay                                               | Fraud prevention, security and compliance                                                    |
| Device or other IDs      | Device or other IDs          | Yes, **by the Razorpay SDK**                                                                     | No (service provider)                                              | Required to pay                                               | Fraud prevention, security and compliance                                                    |
| App info and performance | Crash logs; Diagnostics      | **No** in this build (Sentry has no DSN)                                                         | -                                                                  | -                                                             | -                                                                                            |

Answer **No** for everything else: precise location, address, race, religion, sexual
orientation, political views, other info, credit score, other financial info, health,
fitness, emails, SMS, photos, videos, audio, music, files, calendar, contacts, web browsing
history, other app activity.

For each "Yes" row, Play asks whether the data is processed ephemerally: answer **No**.

## Section 3: Things that change these answers (update the form BEFORE releasing such a build)

| Change                                                    | Rows to add                                                                                                                   |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Push notifications on (`GOOGLE_SERVICES_JSON` set in EAS) | Device or other IDs: push token, collected by ETicketsGo, App functionality                                                   |
| Crash reporting on (`EXPO_PUBLIC_SENTRY_DSN` set)         | Crash logs + Diagnostics, collected, not shared, Analytics. User ID (account number only)                                     |
| Play Integrity turned on in the production API            | No new row (Google processes it; we receive only a verdict and do not store it). The privacy policy already describes it.     |
| Stripe Checkout                                           | Opens in the browser (Custom Tab), not an in-app SDK, so it adds no row. Stripe's page is covered by Stripe's privacy policy. |

## Section 4: Deletion and retention (what the form and the deletion URL promise)

- In-app: Account > Delete account. The user types DELETE, then the account is deleted and
  every device is signed out (verified on QA 2026-12-05: afterwards the API refuses the login
  with 401).
- Web: https://www.eticketsgo.com/delete-account explains the in-app path and a
  request-by-contact path for people without the app.
- Kept after deletion: the purchase record, for tax and dispute purposes, with name and email
  removed. Tickets already bought stay valid.
