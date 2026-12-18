# Product completeness matrix

**Purpose.** One page that says, for every feature a ticketing customer, organizer or app store
expects, whether ETicketsGo has it, whether it is switched on, and how we know. It exists so that a
basic feature is never again found missing after a release (mobile push was: the code was there,
but no Firebase project, no `google-services.json` and `PUSH_PROVIDER=log` on QA and PROD).

**As of 2026-12-15.** Audited read-only against `main` 49253b87 (QA and PROD run 49253b87 on all
five services). Sources: the code, the Prisma schema, tests, CI config, `gh`, and the go-live docs.
Docs were used as leads only; every row was checked against code. Nothing in any environment was
read or changed for this audit.

**Baseline.** What a buyer or organizer would expect from BookMyShow, Eventbrite, Ticketmaster or
Ticket Tailor, cut down to what a one-person company needs. Enterprise features (resale markets,
dynamic pricing, multi-team workflows, data warehouses) are left out on purpose.

## How to read this page

Status (one per row):

| Status                  | Meaning                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| PROD verified           | Built, switched on, and a go-live record or release note shows it exercised in production.        |
| QA verified             | Built and proven on QA (an end-to-end test or a QA record). May also be deployed to PROD, unused. |
| Not configured          | 8                                                                                                 |
| Disabled                | Built and configurable, but deliberately switched off by a flag or an owner decision.             |
| Partial                 | 20                                                                                                |
| Unverified              | Code and unit tests exist, but there is no QA or PROD record of a person using it.                |
| Implemented, QA pending | 3                                                                                                 |
| Missing                 | 11                                                                                                |
| N/A                     | Not needed for this product or not yet relevant.                                                  |

Priority (how much the feature matters, not how hard it is):

- **P0** critical: production or money risk now.
- **P1** fundamental for launch (web launch, or the store release of the app named in the row).
- **P2** important for a good experience.
- **P3** future or nice to have.

**Open** = `yes` when something is still to be done for that row (code, configuration, an owner
decision or a verification). The release gate in `LAUNCH-TRACKER.md` counts open P0 and P1 rows.

Evidence paths are relative to the repository root. "Tracker X" means the row `X` in
[LAUNCH-TRACKER.md](LAUNCH-TRACKER.md).

## Executive summary

- **The product is broad and mostly real.** Discovery, general admission and reserved seating,
  guest checkout, Razorpay (UPI) payments, refunds, QR tickets, the door screen with duplicate-scan
  refusal, organizer reports and attendee exports, founder-operated payouts, email and India SMS
  are built and QA-proven; Razorpay payments, refunds, email and India SMS have been used in
  production.
- **The recurring problem is "built but not switched on".** 16 rows are built but not configured
  or disabled: mobile push, web push, crash reporting (API and app), Apple and Google Wallet,
  WhatsApp, US transactional SMS, event reminders, offline check-in, promo codes, campaigns, the
  admin access gate, Play Integrity, bot checks and GST. Each needs an outside account or an owner
  decision, listed in "Owner actions".
- **Real code gaps are few and small:** a forced-update check for the app, error reporting in the
  three web apps, signed Apple/Google Wallet passes, an organizer "you sold tickets" notice, a
  "download my data" option, saved events that follow the account, join links for online events.
- **Open P0 (2):** GST is not charged on
  India sales while real sales happen; the platform has twice gone fully offline because of the
  Railway usage limit, and nothing alerted.
- **Not verified on real hardware or in signed-in PROD:** door scanners, the signed-in PROD walk,
  a live US card sale, a dispute. These are owner verifications, not code.

Counts (rows in the matrix below):

| Status                  | Rows |
| ----------------------- | ---- |
| PROD verified           | 19   |
| QA verified             | 75   |
| Not configured          | 10   |
| Disabled                | 9    |
| Partial                 | 18   |
| Unverified              | 9    |
| Missing                 | 9    |
| Implemented, QA pending | 5    |
| N/A                     | 2    |
| **Total**               | 156  |

| Priority | Rows | Open |
| -------- | ---- | ---- |
| P0       | 23   | 2    |
| P1       | 64   | 15   |
| P2       | 43   | 24   |
| P3       | 26   | 19   |

## The matrix

### 1. Registration, sign-in and account

| Id      | Feature                                                                  | Status         | Pri | Open | Evidence                                                                                                                      | Gap / next step                                                                             |
| ------- | ------------------------------------------------------------------------ | -------------- | --- | ---- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| AUTH-01 | Email and password sign-up and sign-in, session refresh, sign out of all | QA verified    | P1  | no   | `apps/api/src/auth/auth.controller.ts`; `refresh-rotation.http.integration-postgres.spec.ts`; `session-freshness...spec.ts`   | Signed-in PROD walk is OPS-10                                                               |
| AUTH-02 | Phone number sign-in with a text code (India MSG91, US/Canada Twilio)    | PROD verified  | P1  | no   | `apps/api/src/auth/phone-otp.service.ts`; `phone-otp.msg91-dlt.spec.ts`; `MSG91-DLT-CHECKLIST.md` (PROD India SMS live 10-30) | US/Canada sign-in code live per `docs/PRODUCT-CURRENT-STATE.md` section 5, not re-checked   |
| AUTH-03 | Email address verification code                                          | QA verified    | P2  | no   | `apps/api/src/auth/email-verification.service.ts`                                                                             |                                                                                             |
| AUTH-04 | Password reset by email                                                  | QA verified    | P1  | no   | `apps/api/src/auth/password-reset.integration-postgres.spec.ts`                                                               | Reset by SMS deferred (by design)                                                           |
| AUTH-05 | Admin two-step sign-in (MFA app codes, recovery codes)                   | PROD verified  | P0  | no   | `apps/api/src/auth/mfa/`; Tracker AR-38 (PROD): fee approver holds MFA                                                        |                                                                                             |
| AUTH-06 | Sign in with Google / Apple                                              | Missing        | P3  | yes  | No Google or Apple strategy in `apps/api/src/auth/`                                                                           | Not needed: phone codes cover it. If added on iOS, Apple also requires Sign in with Apple   |
| AUTH-07 | Profile edit, add a phone to an account                                  | QA verified    | P2  | no   | `apps/customer-web/app/[locale]/account/profile/`; `POST auth/phone/attach/*`                                                 |                                                                                             |
| AUTH-08 | Delete my account (web and app; store requirement)                       | QA verified    | P1  | no   | `apps/api/src/users/account-deletion.service.ts` (+spec); web `/delete-account`; app `app/account/delete.tsx` (+test)         | Play needs the web deletion URL: `/delete-account` exists                                   |
| AUTH-09 | Organizer team: invites and roles (owner, manager, check-in staff)       | QA verified    | P1  | no   | `Role` enum `apps/api/prisma/schema.prisma:15`; `invited-member-roles.http.integration-postgres.spec.ts`; `/organizer/team`   |                                                                                             |
| AUTH-10 | Bot check on sign-up and guest checkout (Turnstile), Play Integrity      | Not configured | P2  | yes  | `TURNSTILE_MODE` default `off` (`apps/api/src/config/configuration.ts:1002`); `PLAY_INTEGRITY_*` unset                        | Owner: decide Turnstile `adaptive` on the web; Play Integrity after the Play listing exists |
| AUTH-11 | Auth hardening (MFA attempt race, first enrolment, token life on reset)  | Partial        | P2  | yes  | Tracker SEC-2 (AR-59); open proposal PR #678                                                                                  | Code                                                                                        |

### 2. Discovery (location, search, filters, favorites, sharing)

| Id      | Feature                                                           | Status                  | Pri | Open | Evidence                                                                                                                                           | Gap / next step                 |
| ------- | ----------------------------------------------------------------- | ----------------------- | --- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| DISC-01 | Location-aware home and city pages (India, US, Canada)            | PROD verified           | P1  | no   | `apps/api/src/discovery/location.service.ts`; `apps/customer-web/app/[locale]/events/{in,us,ca}/[city]/`; PROD pages served                        | City picker copy bug is DISC-10 |
| DISC-02 | Text search                                                       | QA verified             | P1  | no   | `apps/api/src/events/events.controller.ts:518` (`q`)                                                                                               |                                 |
| DISC-03 | Filters: category, date range, free only, country and city        | QA verified             | P1  | no   | `apps/api/src/events/events.controller.ts:540-556`                                                                                                 |                                 |
| DISC-04 | Price range, sort and distance filters                            | Missing                 | P3  | yes  | Not in the list schema above                                                                                                                       | Add only if buyers ask          |
| DISC-05 | Saved events (favorites)                                          | Implemented, QA pending | P2  | yes  | PR #804: `SavedEvent` model, `/users/me/saved-events`, web merge on sign-in (`apps/customer-web/lib/saved.ts`), app heart + Profile > Saved events | QA check on web and Android     |
| DISC-06 | Follow an organizer; new-event notices to followers               | QA verified             | P2  | no   | `OrganizerFollow` model; `/account/following`; `docs/PRODUCT-CURRENT-STATE.md` section 4                                                           |                                 |
| DISC-07 | Share an event (share dialog, Android share sheet, WhatsApp link) | QA verified             | P1  | no   | `apps/customer-web/components/share-dialog.tsx`; `apps/customer-mobile/app/event/[slug].tsx:724`                                                   |                                 |
| DISC-08 | Films: listings, showtimes, star ratings and votes                | QA verified             | P1  | no   | `apps/customer-web/app/[locale]/movies/`; `apps/api/src/reviews/`; `Review` model                                                                  |                                 |
| DISC-09 | Recommendations and "continue exploring"                          | QA verified             | P3  | no   | `apps/api/src/recommendations/`; `ids` filter in `events.controller.ts`                                                                            |                                 |
| DISC-10 | City search says "No events yet" where an online event exists     | Partial                 | P3  | yes  | Tracker DISC-1                                                                                                                                     | Copy fix                        |

### 3. Events: create, approve, publish, schedule, cancel

| Id      | Feature                                                                                  | Status                  | Pri | Open | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                    | Gap / next step                                                                                                                                                                                                              |
| ------- | ---------------------------------------------------------------------------------------- | ----------------------- | --- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| EVT-01  | Event wizard: details, images, ticket types, sessions, quick seating                     | QA verified             | P1  | no   | `apps/organizer-web/app/organizer/events/new/`; Tracker SEAT-1                                                                                                                                                                                                                                                                                                                                                                              |                                                                                                                                                                                                                              |
| EVT-02  | Organizer approval with legal identity and bank checks                                   | PROD verified           | P0  | no   | Tracker capability rows "Legal identity verification" and "Bank verification" (#628, #629 in PROD)                                                                                                                                                                                                                                                                                                                                          |                                                                                                                                                                                                                              |
| EVT-02b | Self-service organizer application: checklist, submit for approval, per-item corrections | Implemented, QA pending | P1  | yes  | `packages/shared-types/src/organizer-application.ts` (+spec); `apps/api/src/organizations/organization-application.service.ts` (+spec); `/organizer/onboarding` checklist; admin `/admin/organizers/[id]` application review; event submit gates in `events.service.ts` (`assertOrganizationMaySell`, specs in `auto-approve-trusted-organizers.spec.ts`)                                                                                   | Verify on QA after merge. Registration no longer pages admins; only complete submissions do. Payout-setup item reads bank verification today (`payout-setup-status.ts`); plug in provider status when automated payouts land |
| EVT-03  | Event review, approval, and re-review after changes                                      | QA verified             | P1  | no   | Tracker MOD-REVIEW-1 (#734-#738)                                                                                                                                                                                                                                                                                                                                                                                                            | Known limits MOD-LIM-1/2 (P3)                                                                                                                                                                                                |
| EVT-04  | Publish, pause, resume; multi-session events; cinema scheduling                          | QA verified             | P1  | no   | `EventSession` model; `/organizer/calendar`; `/organizer/cinemas/[id]/schedule`                                                                                                                                                                                                                                                                                                                                                             |                                                                                                                                                                                                                              |
| EVT-05  | Cancel an event or show, with refunds and the cancellation fee policy                    | QA verified             | P0  | no   | `apps/api/src/refunds/`; `apps/e2e/tests/event-delete.spec.ts`; #768-#778                                                                                                                                                                                                                                                                                                                                                                   |                                                                                                                                                                                                                              |
| EVT-06  | Event completion records and test-event archive                                          | Partial                 | P2  | yes  | Tracker OPS-VERIFY-1: first PROD `EVENT_COMPLETED` rows were due 2026-12-12, not yet confirmed                                                                                                                                                                                                                                                                                                                                              | Read-only check                                                                                                                                                                                                              |
| EVT-07  | Online events: join link sent to buyers                                                  | Implemented, QA pending | P2  | yes  | PR feat/online-event-join-link: `EventOnlineAccess` table (own table, never on the event row); organizer "Join link" on event edit (https only, owners/managers of the event's org); shown only to CONFIRMED or partly refunded (ticket left) holders on the booking page (web account, guest link, Android) and in confirmation + reminder emails, looked up at send time (never in payloads, push, SMS or logs); real-Postgres HTTP tests | QA: set a link on QA, book, check page + email; refunded/cancelled lose it. Always visible to valid holders (no reveal window). Follow-up: "link changed" email to holders                                                   |
| EVT-08  | Organizer help text says pause/resume is free of review                                  | Partial                 | P3  | yes  | Tracker MOD-UI-2                                                                                                                                                                                                                                                                                                                                                                                                                            | Copy fix                                                                                                                                                                                                                     |
| EVT-09  | Sell at the door during the event (counter)                                              | QA verified             | P2  | no   | `/organizer/counter`; #765                                                                                                                                                                                                                                                                                                                                                                                                                  | App part on hold                                                                                                                                                                                                             |

### 4. Ticket selection, reserved seating, booking, checkout

| Id      | Feature                                                                  | Status        | Pri | Open | Evidence                                                                        | Gap / next step                                |
| ------- | ------------------------------------------------------------------------ | ------------- | --- | ---- | ------------------------------------------------------------------------------- | ---------------------------------------------- |
| BOOK-01 | General admission: ticket types, quantities, limits                      | PROD verified | P0  | no   | Tracker IND-NOTIFY (PROD booking ETG-IND-2026-000002)                           |                                                |
| BOOK-02 | Reserved seating: seat maps, sections, buyer seat map, seat holds        | QA verified   | P1  | no   | `SeatMap`/`ShowSeat` models; Redis seat lock (ADR-039); Tracker SEAT-1          | Deployed to PROD; no PROD seated sale recorded |
| BOOK-03 | Seat/ticket hold expiry and release                                      | QA verified   | P0  | no   | `apps/api/src/inventory/`; worker expiry jobs                                   |                                                |
| BOOK-04 | Guest checkout (no account) with an emailed access link                  | QA verified   | P1  | no   | `GuestBookingAccess` model; `/booking/access/[token]`                           |                                                |
| BOOK-05 | Price shown up front with a fee breakdown (US all-in prices)             | QA verified   | P0  | no   | `packages/web-kit/src/price-display.ts`; `docs/compliance/US-ALL-IN-PRICING.md` | Counsel review of US wording is an owner item  |
| BOOK-06 | Free events: no payment step, no fee                                     | PROD verified | P1  | no   | Tracker FIN-3 (a PROD free booking)                                             | FIN-3 settlement bug is PAY-16                 |
| BOOK-07 | Add-ons and bundles                                                      | Unverified    | P3  | yes  | `AddOn`, `Bundle` models; Tracker FIN-2 (tax on add-ons)                        | QA walk before any organizer uses it           |
| BOOK-08 | Waitlist for sold-out events                                             | Missing       | P3  | yes  | No model or endpoint                                                            | Later                                          |
| BOOK-09 | Checkout inside the Android app needs sign-in (no guest checkout in app) | Partial       | P3  | yes  | `apps/customer-mobile/app/checkout.tsx:367`                                     | Acceptable for v1                              |
| BOOK-10 | Find my booking / resend tickets                                         | QA verified   | P2  | no   | `/booking/find`                                                                 |                                                |
| BOOK-11 | Paid after the hold expired (late capture) recovery                      | QA verified   | P0  | no   | `LATE_CAPTURE_MODE`; `LateCapture` model; release 2026-11-25                    |                                                |

### 5. Payments, wallets, UPI, refunds, settlements, payouts

| Id      | Feature                                                                                                                                                            | Status        | Pri | Open | Evidence                                                                                                                                                                                                                                                                                                                                     | Gap / next step                                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- | --- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| PAY-01  | India: Razorpay checkout (UPI, cards, net banking, wallets, UPI QR)                                                                                                | PROD verified | P0  | no   | `docs/PRODUCT-CURRENT-STATE.md` (first real UPI payment 2026-10-17); Tracker IND-NOTIFY                                                                                                                                                                                                                                                      | Methods shown are what the Razorpay account has switched on                                                      |
| PAY-02  | USA: Stripe hosted card checkout                                                                                                                                   | QA verified   | P1  | yes  | `apps/api/src/payments/provider/stripe-payment.provider.ts`; `apps/e2e/tests/qa-usd-stripe.spec.ts`; Tracker PAY-US-2                                                                                                                                                                                                                        | No live USD sale or refund in PROD yet. Owner: one controlled live USD sale and refund                           |
| PAY-03  | Apple Pay / Google Pay on US checkout                                                                                                                              | Unverified    | P2  | yes  | Stripe Checkout shows them when switched on in the Stripe Dashboard                                                                                                                                                                                                                                                                          | Owner: switch on in Stripe; check once on a phone                                                                |
| PAY-04  | Refunds: request, approve, provider refund, partial, cancellation fee                                                                                              | PROD verified | P0  | no   | `apps/api/src/refunds/`; Tracker REC-519 (Razorpay refund processed in PROD)                                                                                                                                                                                                                                                                 |                                                                                                                  |
| PAY-05  | Buyer asks for a refund from the account or app                                                                                                                    | QA verified   | P2  | no   | `REFUND_REQUESTED` notification; `apps/customer-mobile/docs/KNOWN-LIMITATIONS.md`                                                                                                                                                                                                                                                            |                                                                                                                  |
| PAY-06  | Chargebacks / disputes: captured from webhooks, admin list, notices                                                                                                | Unverified    | P1  | yes  | `apps/api/src/payments/dispute/`; `razorpay-webhook.processor.ts:226`; `/admin/disputes`; runbook `docs/runbooks/DISPUTES.md` (2026-12-15)                                                                                                                                                                                                   | Owner: tick dispute events on both webhooks (OWNER-ACTIONS-CHECKLIST s7); first real dispute follows the runbook |
| PAY-07  | Settlement ledger, payout allocation, finance reconciliation                                                                                                       | QA verified   | P0  | no   | `Settlement`, `PayoutAllocation` models; `/admin/finance-reconciliation`                                                                                                                                                                                                                                                                     |                                                                                                                  |
| PAY-08  | India organizer payout (manual bank transfer, founder can pay)                                                                                                     | PROD verified | P0  | no   | PROD read-only check 2026-12-15: Payout table, Stitch & Spills, INR 5,535.00, status PAID (paidAt 2026-11-30); #796 founder payouts                                                                                                                                                                                                          | Closed: first real organizer payout recorded as PAID in PROD                                                     |
| PAY-09  | US organizer payout (manual)                                                                                                                                       | QA verified   | P1  | no   | Tracker "USA manual payout lifecycle" (QA certified)                                                                                                                                                                                                                                                                                         | No US organizer sales in PROD yet                                                                                |
| PAY-10  | Manual payout recording (bank transfer, founder marks paid)                                                                                                        | PROD verified | P0  | no   | `apps/api/src/payouts/`; PAY-08, PAY-09; stays the default for every existing settlement                                                                                                                                                                                                                                                     | Remains the exception path once automatic payouts are on                                                         |
| PAY-10a | Automated payout, USA (Stripe Connect transfer after the hold)                                                                                                     | QA verified   | P2  | no   | PR #828 + platform earnings sweep and organizer bank step (#831); default-on opt-in once Stripe verifies (charges, payouts, `transfers` active), Super Admin OFF stays off; `docs/finance/AUTOMATED-PAYOUTS.md` sections 8, 10; flags `PAYOUT_EXECUTION_ENABLED`, `AUTOMATIC_PAYOUTS_ENABLED`, `PLATFORM_EARNINGS_SWEEP_ENABLED` off in PROD | Owner: platform payout schedule Manual, Connect webhook endpoint + secret, flags                                 |
| PAY-10b | Automated payout, India (Razorpay Route: linked account created from saved details, held transfer released after the hold, sub-Rs 1 amounts carried and paid once) | Unverified    | P2  | yes  | PR #828 + feat/razorpay-linked-accounts (code + integration tests on a fake of the v2 API); QA probe 2026-12-17: `POST /v2/accounts` 403, Route not enabled on the test account                                                                                                                                                              | Owner: ask Razorpay to enable Route + direct transfers, tick Route webhooks, `RAZORPAY_ROUTE_ENABLED`            |
| PAY-11  | Processing fee (flat 2% in both markets)                                                                                                                           | PROD verified | P1  | no   | `ProcessingFeeSetting` model; PROD release 2026-12-14                                                                                                                                                                                                                                                                                        | Cost-recovery mode off until legal/tax confirm                                                                   |
| PAY-12  | Receipts for buyers; organizer receipts                                                                                                                            | QA verified   | P1  | no   | `apps/api/src/receipts/`; `/account/receipts`; `/organizer/receipts`                                                                                                                                                                                                                                                                         |                                                                                                                  |
| PAY-13  | Pay at the venue / cash                                                                                                                                            | Unverified    | P3  | yes  | `CASH_PAYMENTS_ENABLED`; Tracker SEAT-1 (pay at venue for a whole unit)                                                                                                                                                                                                                                                                      |                                                                                                                  |
| PAY-14  | Organizer subscription plans (Pro, Premium)                                                                                                                        | Disabled      | P3  | no   | `BILLING_ENABLED` off (`docs/PRODUCT-CURRENT-STATE.md` section 8)                                                                                                                                                                                                                                                                            | Owner decision                                                                                                   |
| PAY-15  | Payout bank reference shown to organizer; duplicate "mark paid" audited                                                                                            | Partial       | P3  | yes  | Tracker PAY-3, PAY-4                                                                                                                                                                                                                                                                                                                         | Code                                                                                                             |
| PAY-16  | A free booking creates a USD settlement even in India                                                                                                              | Partial       | P2  | yes  | Tracker FIN-3                                                                                                                                                                                                                                                                                                                                | Code                                                                                                             |

### 6. Notifications: push, in-app, SMS, email, preferences

| Id      | Feature                                                               | Status                  | Pri | Open | Evidence                                                                                                                                                                   | Gap / next step                                                                                                             |
| ------- | --------------------------------------------------------------------- | ----------------------- | --- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| NOTI-01 | Transactional email (Amazon SES), one branded layout for every type   | PROD verified           | P0  | no   | Tracker "Email design system" (live 2026-12-10); Tracker IND-NOTIFY                                                                                                        | Real mail-client look not checked (EMAIL-7, P2)                                                                             |
| NOTI-02 | Bounce and complaint handling, suppression list                       | QA verified             | P1  | no   | `apps/api/src/notifications/delivery/`; `SuppressedDestination` model; `PROD-SES-SNS-CHECKLIST.md`                                                                         |                                                                                                                             |
| NOTI-03 | India SMS (MSG91, DLT): sign-in code, booking confirmed and cancelled | PROD verified           | P1  | no   | `MSG91-DLT-CHECKLIST.md` status 2026-10-30; Tracker IND-NOTIFY                                                                                                             |                                                                                                                             |
| NOTI-04 | US/Canada transactional SMS (Twilio)                                  | Disabled                | P2  | yes  | `SMS_TRANSACTIONAL_MARKETS` default `IN` (`configuration.ts:1321`)                                                                                                         | Owner: decide after A2P 10DLC check                                                                                         |
| NOTI-05 | Mobile push (Android, FCM via Expo)                                   | Not configured          | P1  | yes  | `channels/push.channel.ts`; `UserDevice` model; `PUSH_PROVIDER=log` QA and PROD; no `googleServicesFile` (`app.config.ts:47-55`)                                           | Completion PR in progress in parallel. Owner: Firebase project, `google-services.json` to EAS, FCM credential; set provider |
| NOTI-06 | Web push (browser)                                                    | Not configured          | P3  | yes  | `notifications/web-push/`; `PushSubscription` model; `WEBPUSH_PROVIDER=log`                                                                                                | Owner: VAPID keys if wanted                                                                                                 |
| NOTI-07 | In-app notification feed (web)                                        | QA verified             | P2  | no   | `channels/in-app.channel.ts`; `notifications/feed/`; `/account/notifications`                                                                                              | No feed screen in the Android app (settings only)                                                                           |
| NOTI-08 | Notification preferences, consent, one-click unsubscribe              | QA verified             | P1  | no   | `notification-preferences.service.ts`; `/unsubscribe/[token]`; `channels/list-unsubscribe.ts`                                                                              |                                                                                                                             |
| NOTI-09 | Event reminder before the event (email, SMS)                          | Disabled                | P2  | yes  | `NOTIFICATION_REMINDERS_ENABLED` unset (`docs/PRODUCT-CURRENT-STATE.md` section 5)                                                                                         | Owner: switch on after one QA check. Every major platform sends one                                                         |
| NOTI-10 | WhatsApp messages (India)                                             | Not configured          | P2  | yes  | `channels/whatsapp.channel.ts`; `WHATSAPP_PROVIDER` default `log`                                                                                                          | Owner: MSG91 or Meta WhatsApp account and templates                                                                         |
| NOTI-11 | Organizer told when tickets sell (per sale or daily summary)          | Implemented, QA pending | P2  | yes  | PR #803: `apps/api/src/reports/organizer-sales-summary.service.ts`, type ORGANIZER_DAILY_SALES_SUMMARY (email + inbox), flag `ORGANIZER_DAILY_SALES_SUMMARY_ENABLED` (off) | QA: turn flag on, check one summary; then owner decides PROD                                                                |
| NOTI-12 | Missing fields in some emails; 3 declared types never sent            | Partial                 | P3  | yes  | Tracker EMAIL-4, EMAIL-5                                                                                                                                                   | Code                                                                                                                        |
| NOTI-13 | Look of the new emails in Gmail, Outlook, Apple Mail, dark mode       | Unverified              | P2  | yes  | Tracker EMAIL-7                                                                                                                                                            | Owner: open the 26 samples in real clients                                                                                  |

### 7. Tickets: download, sharing, wallets, offline

| Id     | Feature                                           | Status         | Pri | Open | Evidence                                                                                                            | Gap / next step                                                                |
| ------ | ------------------------------------------------- | -------------- | --- | ---- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| TKT-01 | QR ticket in the account, the email and the app   | PROD verified  | P0  | no   | `apps/api/src/tickets/qr.service.ts`; Tracker IND-NOTIFY                                                            |                                                                                |
| TKT-02 | Print or save tickets as PDF (browser print page) | QA verified    | P2  | no   | `/booking/[id]/tickets/print`; `/account/bookings/[bookingId]/tickets/print`                                        | No PDF attached to the email (P3, optional)                                    |
| TKT-03 | Tickets open with no signal in the Android app    | QA verified    | P1  | no   | `src/features/bookings/use-offline-tickets.ts`, `offline-wallet.tsx` (+test); `docs/OFFLINE-BEHAVIOR.md` (app docs) | Verified on an emulator, not at a real gate                                    |
| TKT-04 | Add to Apple Wallet                               | Not configured | P2  | yes  | `apple-wallet.adapter.ts` signs a `.pkpass`; `GET /wallet/tickets/:id/apple`; tests use throwaway certs             | Owner: Pass Type ID cert + WWDR (checklist 11). Not built: pass updates        |
| TKT-05 | Save to Google Wallet                             | Not configured | P2  | yes  | `google-wallet.adapter.ts` signs a save link; `GET /wallet/tickets/:id/google`; tests use a throwaway key           | Owner: issuer + service account (checklist 11). Not built: revoke a saved pass |
| TKT-06 | Put an attendee's name on a ticket / invite them  | Unverified     | P3  | yes  | `TicketInvite` model; `ATTENDEE_INVITED` notification                                                               |                                                                                |
| TKT-07 | Transfer a ticket to another person               | Missing        | P3  | yes  | `TICKET_TRANSFERRED` declared, never sent (Tracker EMAIL-5)                                                         | Later                                                                          |
| TKT-08 | Share a booking with a link                       | QA verified    | P3  | no   | `apps/api/src/sharing/`; `/share/[token]`                                                                           |                                                                                |

### 8. QR scanning, offline check-in, staff permissions, duplicates

| Id     | Feature                                                               | Status      | Pri | Open | Evidence                                                                                | Gap / next step                                            |
| ------ | --------------------------------------------------------------------- | ----------- | --- | ---- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| CHK-01 | Door screen: camera scan and manual lookup                            | QA verified | P0  | no   | `/organizer/events/[id]/checkin`; Tracker GATE-1 (QA 16/16)                             | Signed-in PROD use is OPS-10                               |
| CHK-02 | Duplicate scan refused (server verdict, parallel re-scans)            | QA verified | P0  | no   | `apps/api/src/checkins/checkins.service.ts:300`; Tracker CHK-QA                         |                                                            |
| CHK-03 | Refunded or cancelled ticket refused at the door                      | QA verified | P0  | no   | Tracker CHK-QA                                                                          |                                                            |
| CHK-04 | Staff permissions: check-in staff role, registered door devices       | QA verified | P1  | no   | `Role.CHECKIN_STAFF`; `CheckInDevice` model; `/organizer/events/[id]/devices`           |                                                            |
| CHK-05 | Offline check-in (device manifest, later reconciliation)              | Disabled    | P2  | yes  | `OFFLINE_CHECKIN_ENABLED` unset (Tracker GATE-3); 12 `apps/e2e/tests/offline-*.spec.ts` | Owner: switch on when an event has poor signal at the door |
| CHK-06 | Real hardware: Android and iPhone cameras, USB and Bluetooth scanners | Unverified  | P1  | yes  | Tracker GATE-2 (simulated in Chromium only)                                             | Owner: one test with each device type                      |

### 9. Organizer tools

| Id     | Feature                                         | Status      | Pri | Open | Evidence                                                                                              | Gap / next step                            |
| ------ | ----------------------------------------------- | ----------- | --- | ---- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| ORG-01 | Dashboard, sales reports, CSV exports           | QA verified | P1  | no   | `apps/api/src/analytics/business-reports.controller.ts`; `organizer-report-reconciliation...spec.ts`  |                                            |
| ORG-02 | Attendee list and CSV export                    | QA verified | P1  | no   | `apps/api/src/attendees/event-attendees.controller.ts`; `/organizer/events/[id]/attendees`            |                                            |
| ORG-03 | Orders and refunds for the organizer            | QA verified | P1  | no   | `/organizer/events/[id]/orders`; `/organizer/refunds`                                                 |                                            |
| ORG-04 | Finance and payouts pages                       | QA verified | P1  | no   | `/organizer/finance`; `/organizer/payouts`                                                            | PAY-15                                     |
| ORG-05 | Promo / discount codes                          | Disabled    | P2  | yes  | `Coupon` model; `COUPONS_ENABLED` (default true, `configuration.ts:237`), off in PROD (Tracker FIN-2) | Owner decision; FIN-2 coupon fee cap first |
| ORG-06 | Email campaigns to followers                    | Disabled    | P3  | yes  | `CAMPAIGNS_ENABLED` default false; needs postal addresses and the SES marketing sender                | Owner                                      |
| ORG-07 | Promote page: share links and copy for an event | QA verified | P2  | no   | `/organizer/events/[id]/promote`                                                                      |                                            |
| ORG-08 | Venues, spaces and seat-map editor              | QA verified | P1  | no   | Tracker SEAT-1                                                                                        |                                            |

See also: Sales notifications to organizers: see NOTI-11.

### 10. Support, feedback, retention, disputes

| Id     | Feature                                                                    | Status      | Pri | Open | Evidence                                                                           | Gap / next step                   |
| ------ | -------------------------------------------------------------------------- | ----------- | --- | ---- | ---------------------------------------------------------------------------------- | --------------------------------- |
| SUP-01 | Help pages, contact form, support reference numbers (ETG-SUP)              | QA verified | P1  | no   | `apps/api/src/support/`; `support-reference.integration-postgres.spec.ts`; `/help` |                                   |
| SUP-02 | Complaint form                                                             | QA verified | P1  | no   | `/help/complaint`; `apps/api/src/support/complaints.spec.ts`                       | Named grievance officer is SEC-08 |
| SUP-03 | Post-event feedback, organizer ratings view, exit reason, retention report | QA verified | P2  | no   | `apps/api/src/retention/`; feedback flags ON in PROD (2026-12-15)                  | First PROD sends not yet seen     |
| SUP-04 | Admin support inbox                                                        | QA verified | P2  | no   | `/admin/support`                                                                   |                                   |

See also: Disputes: see PAY-06.

### 11. Mobile: deep links, updates, permissions, accessibility, offline

| Id     | Feature                                                              | Status                  | Pri | Open | Evidence                                                                                                                                                                                                                                                                    | Gap / next step                                                                                        |
| ------ | -------------------------------------------------------------------- | ----------------------- | --- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| MOB-01 | Android app core journeys (browse, seats, pay, tickets, account)     | QA verified             | P1  | no   | vc17 built from 49253b87; `apps/customer-mobile/docs/ANDROID-DEVICE-TEST-RESULTS.md`; Tracker "Android app" row                                                                                                                                                             | Internal testing GO, production NO-GO (store items MOB-12)                                             |
| MOB-02 | Deep links: `etickets://` and Android App Links for events and films | QA verified             | P2  | yes  | `apps/customer-mobile/app.config.ts` `intentFilters`; Tracker ANDROID-PLAY-4                                                                                                                                                                                                | Owner: Play app-signing SHA-256 into `ANDROID_APP_LINKS` after the Play upload                         |
| MOB-03 | Force update (block versions that are too old)                       | Implemented, QA pending | P1  | yes  | `GET /public/app-config?platform=` (apps/api/src/admin/app-versions.controller.ts); admin Settings "App versions"; app gate `apps/customer-mobile/src/components/update-gate.tsx`; tests in `app-versions.spec.ts`, `app-version*.test.ts`. Not yet tried on a device or QA | Rollout steps and kill switch: `apps/customer-mobile/docs/APP-VERSIONS.md`. Ships in the vc17 rebuild  |
| MOB-04 | Over-the-air updates (expo-updates)                                  | N/A                     | P3  | no   | Not in `apps/customer-mobile/package.json`                                                                                                                                                                                                                                  | Store builds only is a fine choice; MOB-03 covers urgent fixes                                         |
| MOB-05 | Permissions kept to the minimum (notifications only)                 | QA verified             | P1  | no   | `app.config.ts` `permissions`, `blockedPermissions`                                                                                                                                                                                                                         |                                                                                                        |
| MOB-06 | Accessibility: screen reader labels, text scaling; web axe sweep     | QA verified             | P1  | no   | 126 accessibility props in the app; `apps/customer-mobile/docs/ACCESSIBILITY.md`; `docs/accessibility/`                                                                                                                                                                     | Tracker UI-RESP-2 (300% text, P3)                                                                      |
| MOB-07 | Offline and network failure messages                                 | QA verified             | P1  | no   | `@react-native-community/netinfo`; `src/features/bookings/offline-notice.tsx`                                                                                                                                                                                               |                                                                                                        |
| MOB-08 | App crash reporting (Sentry)                                         | Not configured          | P1  | yes  | `apps/customer-mobile/src/services/sentry.ts` (no-op without a DSN; sample 5% prod); `sentry-scrub.ts` + `sentry-scrub.test.ts` (user reduced to id, tokens/emails/phones/query strings stripped); setup in `SENTRY.md`                                                     | Owner: Sentry project `customer-mobile` and `EXPO_PUBLIC_SENTRY_DSN` in the EAS production environment |
| MOB-09 | Phone sign-in in the app with Play Integrity                         | Not configured          | P2  | yes  | `PLAY_INTEGRITY_*` unset; `apps/customer-mobile/docs/PLAY-RELEASE.md` section 7                                                                                                                                                                                             | Owner, after the Play listing                                                                          |
| MOB-11 | iOS app                                                              | Partial                 | P1  | yes  | `apps/customer-ios/README.md` (native SwiftUI Phase 1; writes blocked in Prod; never built); open PR #767; Expo app has an `ios` block; decision paper `docs/go-live/MOBILE-APP-STRATEGY.md`: ship iOS from the Expo app, park SwiftUI                                      | Owner: Apple enrollment + Team ID (checklist s6); then EAS iOS build + TestFlight checks               |
| MOB-12 | Google Play: organization account, listing, data safety, review      | Partial                 | P1  | yes  | Tracker ANDROID-PLAY-1/2/3/5; `apps/customer-mobile/store-listing/`                                                                                                                                                                                                         | Owner                                                                                                  |

See also: Push in the app: see NOTI-05.

### 12. Crash reporting, analytics, monitoring, backups, disaster recovery

| Id     | Feature                                                         | Status         | Pri | Open | Evidence                                                                                                                                                                                                                              | Gap / next step                                                                           |
| ------ | --------------------------------------------------------------- | -------------- | --- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| OPS-01 | API and worker error reporting (Sentry)                         | Not configured | P1  | yes  | `apps/api/src/observability/sentry.ts` + `sentry.spec.ts` (no-op without `SENTRY_DSN`; APP_ENV environment, git-sha release, PII scrub); worker shares it; setup in `SENTRY.md`; Tracker MON-1                                        | Owner: Sentry projects `api` and `worker`, and `SENTRY_DSN` on each service               |
| OPS-02 | Web app error reporting (storefront, organizer, admin)          | Not configured | P1  | yes  | `@sentry/nextjs` in the three web apps; `instrumentation.ts` + `instrumentation-client.ts`; `packages/web-kit/sentry-config.mjs` + `src/sentry-config.spec.ts` (no DSN = no init; scrubber; CSP); setup in `SENTRY.md`; Tracker MON-1 | Owner: Sentry projects and `NEXT_PUBLIC_SENTRY_DSN` on each web service                   |
| OPS-03 | Ops alert emails for money and security events                  | PROD verified  | P0  | no   | Tracker ALERTS (PROD alert received 2026-11-09)                                                                                                                                                                                       | Old recipient still copied until alerts@ is proven                                        |
| OPS-04 | Outside uptime check that wakes the owner                       | Partial        | P1  | yes  | `.github/workflows/uptime.yml` (hourly schedule; GitHub ran it 1-2 times a day this week; failure = GitHub email)                                                                                                                     | Owner: UptimeRobot free, 4 monitors, phone alerts (checklist s4)                          |
| OPS-05 | Railway usage limit removed every PROD deployment (twice, ~7 h) | Partial        | P0  | yes  | `uptime.yml` header (2026-10-25 outage); second outage 2026-11-29; limit raised by the owner                                                                                                                                          | Owner: Railway custom email alert at 60-70% + hard limit 2x a normal month (checklist s1) |
| OPS-06 | Product analytics (funnels, conversion)                         | Missing        | P3  | yes  | Deliberate: `apps/customer-web/app/[locale]/cookies/page.tsx:18` (no trackers)                                                                                                                                                        | Server reports cover sales. Later: cookieless counts of checkout starts and finishes      |
| OPS-07 | Metrics, performance baseline, load tests                       | QA verified    | P2  | no   | `apps/api/src/metrics/`; `scripts/loadtest/k6-*.js`; `docs/reports/PERFORMANCE-VALIDATION.md`                                                                                                                                         |                                                                                           |
| OPS-08 | Nightly verified database backups, off-site copy, backup alerts | PROD verified  | P0  | no   | Owner-verified deployed state 2026-12-15; `docs/deployment/RAILWAY_BACKUP_RECOVERY.md`                                                                                                                                                |                                                                                           |
| OPS-09 | Disaster recovery: restore steps, RPO/RTO, single region        | Partial        | P2  | yes  | `docs/deployment/RAILWAY_BACKUP_RECOVERY.md` section 4; all data in Railway us-west2                                                                                                                                                  | No record in the repo of rebuilding a whole environment from backup; do one drill on UAT  |
| OPS-10 | Signed-in PROD acceptance walk (payouts, admin, door screen)    | Unverified     | P1  | yes  | Tracker PROD-V1, GATE-4; `PROD-ACCEPTANCE-CHECKLIST.md`                                                                                                                                                                               | Owner: walk the checklist once                                                            |

### 13. Security, privacy, fraud, regulatory

| Id     | Feature                                                                        | Status                  | Pri | Open | Evidence                                                                                                                                                                                                                                                                                                                   | Gap / next step                                                                                                                 |
| ------ | ------------------------------------------------------------------------------ | ----------------------- | --- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| SEC-01 | Admin console hidden behind Cloudflare Access                                  | Disabled                | P1  | yes  | Tracker SEC-1 (#600/#603 merged, gate off; DNS at GoDaddy); options in `docs/go-live/OWNER-ACTIONS-CHECKLIST.md` s9 (MFA already on; gate is optional extra)                                                                                                                                                               | Owner: DNS to Cloudflare + one-PIN Access policy, or accept MFA-only in writing                                                 |
| SEC-02 | Tokens in request paths removed from logs                                      | Partial                 | P2  | yes  | Tracker SEC-3 (AR-60)                                                                                                                                                                                                                                                                                                      | Code                                                                                                                            |
| SEC-03 | Public organizer endpoint shows contacts of non-approved organizers            | Partial                 | P3  | yes  | Tracker SEC-4 (AR-61)                                                                                                                                                                                                                                                                                                      | Code                                                                                                                            |
| SEC-04 | Card data never touches our servers (hosted checkout; PCI scope SAQ A)         | QA verified             | P0  | no   | Razorpay Checkout and Stripe Checkout only; `apps/api/src/payments/webhooks/payload-redaction.ts`                                                                                                                                                                                                                          | Owner: yearly SAQ A self-assessment in the Stripe and Razorpay dashboards                                                       |
| SEC-05 | Download my personal data (right of access, DPDP / GDPR-style)                 | Implemented, QA pending | P2  | yes  | PR feat/personal-data-download: `GET /users/me/data-export` (`apps/api/src/users/personal-data-export.service.ts`), JSON file, 3 an hour per account, audited, no-store; web account page "Download your data", Android account row opens it; unit + real-Postgres HTTP tests prove excluded fields and other users absent | QA: download on QA web and from the Android app, check the file; no re-auth step (customer accounts have no step-up primitive)  |
| SEC-06 | Legal pages per market (privacy, terms, refunds, cookies, SMS terms, entities) | QA verified             | P1  | no   | `/privacy`, `/terms`, `/refunds`, `/cookies`, `/sms`; `docs/PRODUCT-CURRENT-STATE.md` section 6                                                                                                                                                                                                                            | Counsel review is an owner item                                                                                                 |
| SEC-07 | Marketing consent, unsubscribe, postal address (CAN-SPAM), DLT (TRAI)          | QA verified             | P1  | no   | `MarketingConsent` model; `channels/list-unsubscribe.ts`; `MSG91-DLT-CHECKLIST.md`                                                                                                                                                                                                                                         |                                                                                                                                 |
| SEC-08 | India: named grievance officer and contact on the site                         | Partial                 | P1  | yes  | Complaint form exists (`/help/complaint`); no grievance officer named in privacy, terms or legal pages                                                                                                                                                                                                                     | Owner: name the officer and give contact details; then a copy change. Consumer Protection (E-Commerce) Rules and DPDP expect it |
| SEC-09 | Where data lives (all in Railway us-west2)                                     | QA verified             | P2  | no   | `docs/security/DATA-RESIDENCY-PRIVACY-AUDIT-2026-11-12.md`                                                                                                                                                                                                                                                                 | Privacy policy must keep saying data is stored in the US                                                                        |
| SEC-10 | Fraud and abuse limits: rate limits, sign-in backoff, SMS abuse guard, caps    | QA verified             | P1  | no   | `apps/api/src/auth/login-backoff.ts`; `otp-sms-guard.ts`; `apps/api/src/pilot/pilot-daily-cap...spec.ts`                                                                                                                                                                                                                   | Bot check is AUTH-10                                                                                                            |
| SEC-11 | GitHub `main` branch protection                                                | Missing                 | P2  | yes  | `gh api .../branches/main/protection` answers "Branch not protected"; no rulesets (Tracker GOV-1)                                                                                                                                                                                                                          | Owner: the repository is public now, so protection is free; require the CI checks                                               |

### 14. Languages, currencies, taxes, time zones

| Id      | Feature                                                         | Status      | Pri | Open | Evidence                                                                              | Gap / next step                                                                                          |
| ------- | --------------------------------------------------------------- | ----------- | --- | ---- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| I18N-01 | English and French (Canada)                                     | QA verified | P2  | no   | `packages/i18n/src/messages/en`, `fr-CA`                                              |                                                                                                          |
| I18N-02 | Indian languages (Hindi, Telugu)                                | Missing     | P3  | yes  | Only `en` and `fr-CA` catalogues                                                      | Later, when Hyderabad demand shows it                                                                    |
| I18N-03 | Currency follows the venue (INR, USD); totals kept per currency | QA verified | P0  | no   | `packages/web-kit/src/price-display.ts`; PR #100                                      |                                                                                                          |
| I18N-04 | Event time zone on pages, tickets and emails                    | QA verified | P1  | no   | `apps/api/src/tickets/ticket-timezone.spec.ts`                                        |                                                                                                          |
| I18N-05 | India GST charged on sales                                      | Disabled    | P0  | yes  | Tracker IND-4 (`tax 0` in PROD); PR #616 open; `docs/INDIA_GST_BUSINESS_DECISIONS.md` | Owner with an accountant: decide now. Real India sales are happening; any GST owed accrues on every sale |
| I18N-06 | US sales tax (on tickets or on our fee)                         | Missing     | P1  | yes  | `docs/guides/STRIPE-US-READINESS.md` ("US sales tax is not configured")               | Owner: tax advice for Idaho before the first US paid sale; then tax rules as data. P1 for US paid sales  |
| I18N-07 | India cinema ticket price ceilings                              | QA verified | P2  | no   | `CinemaPricingPolicy` model; `/admin/cinema-pricing`                                  |                                                                                                          |

### 15. SEO, social, marketing, acquisition

| Id     | Feature                                                       | Status        | Pri | Open | Evidence                                                                                                                | Gap / next step             |
| ------ | ------------------------------------------------------------- | ------------- | --- | ---- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| SEO-01 | Sitemap, robots, page titles, structured data, share previews | PROD verified | P1  | no   | `apps/customer-web/app/sitemap.ts`, `robots.ts`, `opengraph-image.tsx`, `components/json-ld.tsx`; Search Console in use | Was the first outage signal |
| SEO-02 | Public pricing, "sell with us", blog, organizer pages         | QA verified   | P2  | no   | `/pricing`, `/sell`, `/blog`, `/organizers/[id]`                                                                        |                             |
| SEO-03 | Referral programme                                            | Missing       | P3  | yes  | No referral code outside the admin CRM                                                                                  | Later                       |
| SEO-04 | Organizer acquisition CRM (admin)                             | QA verified   | P3  | no   | `/admin/acquisition/*`; `apps/api/src/crm/`                                                                             |                             |

See also: Promo codes: see ORG-05.

### 16. Performance, scalability, usability

| Id      | Feature                                             | Status        | Pri | Open | Evidence                                                     | Gap / next step                                 |
| ------- | --------------------------------------------------- | ------------- | --- | ---- | ------------------------------------------------------------ | ----------------------------------------------- |
| PERF-01 | Large venues: 25k-seat map performance test         | QA verified   | P2  | no   | `apps/e2e/tests/venue-25k-performance.spec.ts`               |                                                 |
| PERF-02 | One API copy in PROD: each deploy is a short outage | Partial       | P2  | yes  | Tracker OPS-2 (accepted 2026-11-06)                          | Deploy outside sale peaks; second replica later |
| PERF-03 | Responsive web design (phones, tablets, desktops)   | PROD verified | P1  | no   | Tracker RESP-DS-1, UI-RESP-1 (owner real-device check)       |                                                 |
| PERF-04 | Web accessibility (axe sweep, keyboard, contrast)   | QA verified   | P1  | no   | `docs/accessibility/`                                        |                                                 |
| PERF-05 | Seat holds under load (Redis locks)                 | QA verified   | P0  | no   | `scripts/loadtest/concurrency.mjs`, `k6-booking.js`; ADR-039 |                                                 |

### 17. Admin simplicity for one founder

| Id     | Feature                                                           | Status      | Pri | Open | Evidence                                                              | Gap / next step                                                                                |
| ------ | ----------------------------------------------------------------- | ----------- | --- | ---- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| ADM-01 | Sole-operator mode: founder approves, verifies and pays alone     | QA verified | P1  | no   | `FOUNDER-OPERATED-CONTROLS.md`; #796; `SOLE_OPERATOR_MODE` on in PROD |                                                                                                |
| ADM-02 | Approval queues for organizers and events                         | QA verified | P1  | no   | `/admin/organizers`, `/admin/events`                                  | Organizer queue and Needs-you count only complete SUBMITTED applications (EVT-02b, QA pending) |
| ADM-03 | "What needs me today" summary                                     | QA verified | P2  | no   | `/admin`, `/admin/ops`                                                |                                                                                                |
| ADM-04 | Fee schedules, tax rules, payment settings                        | QA verified | P1  | no   | `/admin/fee-policies`, `/admin/tax-rules`, `/admin/payment-config`    |                                                                                                |
| ADM-05 | Audit log                                                         | QA verified | P1  | no   | `AuditLog` model; `/admin/audit`                                      |                                                                                                |
| ADM-06 | Size of the admin console (about 60 pages incl. CRM, AI, billing) | Partial     | P3  | yes  | `apps/admin-web/app/admin/`                                           | Hide unused sections (billing, campaigns, AI, CRM) from the menu while they are off            |

### 18. Event categories

| Id     | Feature                                         | Status        | Pri | Open | Evidence                                                                                | Gap / next step                                                  |
| ------ | ----------------------------------------------- | ------------- | --- | ---- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| CAT-01 | Live events (music, comedy, theatre, festivals) | PROD verified | P1  | no   | `EVENT_CATEGORIES` (`apps/organizer-web/lib/templates.ts:94`); PROD event of 2026-11-29 |                                                                  |
| CAT-02 | Films (cinemas, screens, showtimes)             | QA verified   | P1  | no   | `ExperienceType.MOVIE`; `/organizer/cinemas/*`                                          | External cinema systems (Qube) are sandbox only (N/A for launch) |
| CAT-03 | Workshops and conferences                       | QA verified   | P2  | no   | Categories Workshop, Conference, Tech                                                   | Online join link is EVT-07                                       |
| CAT-04 | Community and free events                       | PROD verified | P1  | no   | Category Community; BOOK-06                                                             |                                                                  |
| CAT-05 | Sports (seated arenas)                          | Unverified    | P2  | yes  | Category Sports; Tracker QA-DATA-1 (no QA arena show, 5 venue-map specs skip)           | QA data: create an arena show so the specs run                   |
| CAT-06 | Attractions, museums, tours, theme parks        | N/A           | P3  | no   | `ExperienceType` has MUSEUM, THEME_PARK, ATTRACTION, TOUR; no timed-entry flow verified | Not a launch category                                            |

## Confirmed missing (not built)

| Id      | What                                              | Pri | Size  |
| ------- | ------------------------------------------------- | --- | ----- |
| MOB-03  | Force update (minimum app version)                | P1  | Small |
| OPS-02  | Error reporting in the three web apps             | P1  | Small |
| I18N-06 | US sales tax (decision first, then rules as data) | P1  | Owner |
| NOTI-11 | Organizer sales notice (daily summary)            | P2  | Small |
| EVT-07  | Join link for online events                       | P2  | Small |
| SEC-05  | Download my data                                  | P2  | Small |
| SEC-11  | Branch protection on `main`                       | P2  | Owner |
| DISC-04 | Price range, sort, distance filters               | P3  | Small |
| BOOK-08 | Waitlist                                          | P3  | Med   |
| TKT-07  | Ticket transfer                                   | P3  | Med   |
| AUTH-06 | Google / Apple sign-in                            | P3  | Med   |
| I18N-02 | Hindi and Telugu                                  | P3  | Large |
| SEO-03  | Referrals                                         | P3  | Med   |
| OPS-06  | Product analytics                                 | P3  | Small |

Partly built and worth finishing: DISC-05 (saved events on the account), TKT-04 and TKT-05 (signed
wallet passes), MOB-11 (iOS).

## Built but not configured or disabled

Each of these needs an outside account, a credential, a setting or an owner decision, not code.

| Id        | Feature             | What switches it on                                                                                                                                                                          |
| --------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NOTI-05   | Android push        | Firebase project, `google-services.json` to EAS, FCM credential, `PUSH_PROVIDER`                                                                                                             |
| NOTI-06   | Web push            | VAPID keys, `WEBPUSH_PROVIDER=vapid`                                                                                                                                                         |
| NOTI-10   | WhatsApp            | MSG91 or Meta WhatsApp account, approved templates, `WHATSAPP_PROVIDER`                                                                                                                      |
| NOTI-04   | US/Canada SMS       | `SMS_TRANSACTIONAL_MARKETS` including US/CA after the A2P check                                                                                                                              |
| NOTI-09   | Event reminders     | `NOTIFICATION_REMINDERS_ENABLED`                                                                                                                                                             |
| OPS-01    | API error reporting | Sentry project, `SENTRY_DSN`                                                                                                                                                                 |
| MOB-08    | App crash reporting | Sentry project, `EXPO_PUBLIC_SENTRY_DSN` in the EAS production environment                                                                                                                   |
| AUTH-10   | Bot check           | Cloudflare Turnstile keys, `TURNSTILE_MODE=adaptive` (web only)                                                                                                                              |
| MOB-09    | Play Integrity      | Google Cloud project linked in Play Console, `PLAY_INTEGRITY_*`                                                                                                                              |
| TKT-04    | Apple Wallet        | Apple Pass Type ID certificate (plus the signing code)                                                                                                                                       |
| TKT-05    | Google Wallet       | Google Wallet issuer account and service account (plus the signing code)                                                                                                                     |
| CHK-05    | Offline check-in    | `OFFLINE_CHECKIN_ENABLED` and its time limit                                                                                                                                                 |
| ORG-05    | Promo codes         | `COUPONS_ENABLED` after the FIN-2 fee-cap decision                                                                                                                                           |
| ORG-06    | Campaigns           | Postal addresses, SES marketing sender, `CAMPAIGNS_ENABLED`                                                                                                                                  |
| SEC-01    | Admin access gate   | DNS to Cloudflare, Access application, gate on                                                                                                                                               |
| I18N-05   | India GST           | Owner and accountant decision, then rule activation (#616)                                                                                                                                   |
| PAY-10a/b | Automatic payouts   | Stripe: payout schedule + flags; Razorpay: Route + direct transfers enabled, Route webhooks, flags; organizers fill in the Payouts page form (`docs/finance/AUTOMATED-PAYOUTS.md` section 8) |

## Testing and coverage gaps

- **No automated tests drive the Android app's screens.** 53 unit test files plus a manual device
  plan (`apps/customer-mobile/docs/ANDROID-DEVICE-TEST-PLAN.md`). Mobile CI runs typecheck, lint,
  unit tests and a web export only (`.github/workflows/mobile-ci.yml`). Add a few Maestro flows
  (open event, book free ticket, open ticket offline) when push and force update land.
- **The iOS app is never built in CI** and has never been built by us; no `xcodebuild` job exists.
- **Real hardware never used**: door scanners and phone cameras at a real gate (CHK-06).
- **Never exercised anywhere**: a dispute (PAY-06), a live US card sale in PROD (PAY-02), Apple Pay /
  Google Pay (PAY-03), add-ons and bundles (BOOK-07), pay at the venue (PAY-13).
- **Specs that skip on QA**: 5 venue-map specs need an arena show (Tracker QA-DATA-1).
- **Real mail clients** have not displayed the new emails (NOTI-13).
- **Signed-in PROD walk** not done (OPS-10).
- The API itself is well covered: 817 unit and integration test files, 108 Playwright specs.

## Prioritized roadmap (small slices, P0 and P1 first)

Owner items are marked OWNER; the rest are code.

1. OWNER - I18N-05: GST decision with an accountant; then activate the India rules.
2. OWNER - OPS-05 and OPS-04: Railway spend alert below the limit; an outside uptime monitor that
   alerts the owner's phone.
3. CODE - MOB-03 force update: `GET /public/app-config` returns the minimum version per platform;
   the app checks on start and shows a full-screen "Update" button. Ship in the next store build.
4. CODE - NOTI-05 push: finish the in-flight PR. OWNER: Firebase, then set `PUSH_PROVIDER`.
5. CODE - OPS-02 web error reporting (off until a DSN exists). OWNER: Sentry projects and DSNs for
   API, web apps and the app (OPS-01, MOB-08).
6. OWNER - SEC-08 grievance officer details; CODE: show them on privacy, terms and help.
7. OWNER - SEC-01 admin access gate (DNS to Cloudflare).
8. OWNER - OPS-10 signed-in PROD walk; CHK-06 one real scanner test; PAY-02 one live USD sale and
   refund; PAY-06 confirm dispute webhooks plus a one-page dispute runbook.
9. OWNER - I18N-06 US tax advice before the first paid US sale.
10. OWNER - MOB-12 Play listing and review; MOB-11 decide the iOS path.
11. P2 next: NOTI-09 reminders on; NOTI-11 daily sales summary; EVT-07 join links; DISC-05 saved
    events on the account; TKT-04/05 signed wallet passes; SEC-05 data download; ORG-05 promo
    codes; SEC-11 branch protection; OPS-09 one rebuild drill on UAT.

## Owner actions

| Where                     | Action                                                                                                       | Rows                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------- |
| Accountant                | India GST on fees and tickets; US sales tax for Idaho                                                        | I18N-05, I18N-06        |
| Railway                   | Usage limit with headroom and a spend alert below it                                                         | OPS-05                  |
| Uptime service            | Free monitor on the storefront and `/api/health`, alerts to phone                                            | OPS-04                  |
| Firebase (Google)         | Project for Android push; `google-services.json` into EAS; FCM credential for the API                        | NOTI-05                 |
| Sentry                    | Projects and DSNs for API/worker, web apps, Android app                                                      | OPS-01/02, MOB-08       |
| Google Play Console       | Organization verification (D-U-N-S), internal testing, reviewer account, data safety, content rating, submit | MOB-12                  |
| Google Play / Cloud       | Play app-signing SHA-256 into `ANDROID_APP_LINKS`; Play Integrity project and service account                | MOB-02, MOB-09          |
| Apple Developer           | Decide iOS path; developer account, App Store Connect listing; Pass Type ID certificate for Wallet           | MOB-11, TKT-04          |
| Google Wallet             | Issuer account and service account                                                                           | TKT-05                  |
| Stripe                    | One live USD sale and refund; switch on Apple Pay / Google Pay; dispute events on the webhook; SAQ A         | PAY-02/03/06, SEC-04    |
| Razorpay                  | Dispute events on the webhook; confirm payment methods on the account; SAQ A                                 | PAY-06, SEC-04          |
| DNS (GoDaddy, Cloudflare) | Move DNS to Cloudflare and switch on the admin access gate                                                   | SEC-01                  |
| Legal                     | Name the grievance officer and contact; counsel review of legal pages and US price wording                   | SEC-08, SEC-06          |
| MSG91 / Meta              | WhatsApp account and templates (if wanted)                                                                   | NOTI-10                 |
| Twilio                    | Confirm A2P 10DLC before US transactional SMS                                                                | NOTI-04                 |
| GitHub                    | Branch protection on `main` requiring CI                                                                     | SEC-11                  |
| Flags (approval needed)   | Reminders, promo codes, offline check-in when ready                                                          | NOTI-09, ORG-05, CHK-05 |
| Hardware                  | One test each: Android camera, iPhone camera, USB scanner, Bluetooth scanner                                 | CHK-06                  |
| PROD walk                 | `PROD-ACCEPTANCE-CHECKLIST.md`, signed in                                                                    | OPS-10                  |

## Release-readiness checklists

### Android (Google Play production)

- [ ] No open P0 row in this matrix (I18N-05, OPS-05), or each accepted in writing.
- [ ] MOB-03 force update shipped in the build being submitted.
- [ ] NOTI-05 push: Firebase configured, `PUSH_PROVIDER` set on PROD, a test push received on a phone.
- [ ] MOB-08 crash reporting: DSN in the EAS production profile; one test crash seen in Sentry.
- [ ] MOB-12 Play: organization verified, internal test installed from the opt-in link, reviewer
      account works on PROD, one real free event published, data safety and content rating done.
- [ ] MOB-02 App Links: Play app-signing SHA-256 in `ANDROID_APP_LINKS`; an event link opens the app.
- [ ] Data safety form matches the app: account data, phone, purchase history, crash data if Sentry
      is on, push token; deletion URL `/delete-account`.
- [ ] Device test plan re-run on the release build (`ANDROID-DEVICE-TEST-PLAN.md`), including offline
      tickets (TKT-03) and a Razorpay payment.
- [ ] Release notes and rollback: previous version code kept; staged rollout at a low percentage.

### iOS (App Store)

- [ ] MOB-11 decision recorded: Expo app (recommended for one founder: same code as Android) or the
      native app.
- [ ] Apple Developer Program (organization), App Store Connect app, bundle id, signing.
- [ ] Push on iOS: APNs key (Expo push handles delivery once the key is uploaded).
- [ ] Universal links: `apple-app-site-association` served by the storefront for the app's paths.
- [ ] Force update (MOB-03) and crash reporting (MOB-08) work on iOS.
- [ ] Payments: App Store rules allow external payment for event tickets (physical services), so
      Razorpay/Stripe checkout is allowed; confirm in review notes.
- [ ] Account deletion inside the app (AUTH-08: the Expo app has it).
- [ ] Privacy nutrition labels and the privacy manifest match what the app collects.
- [ ] Apple Wallet (TKT-04) is expected by iPhone users: sign passes before or soon after launch.
- [ ] TestFlight build tested on a real iPhone, including the camera-free ticket view at a gate.

## How to keep this current

1. **Every release PR that touches a user-facing area updates its row here** (status, evidence,
   open). The PR description says which rows changed, or "matrix: no change".
2. A row moves to **PROD verified** only with a go-live record or release note showing it used in
   production; to **QA verified** only with an end-to-end test or a QA record. Code alone is
   **Unverified**.
3. A new feature gets a new row before it ships, with its flag or credential named.
4. Switching a flag or adding a credential in any environment updates the "Built but not configured
   or disabled" table.
5. Review the whole page before any store submission and once a month; update the date at the top.
