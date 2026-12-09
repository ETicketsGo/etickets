# Email design system and email audit (2026-12)

Every email ETicketsGo sends: what sends it, how it looks, what it may say, and what is still open.
Written for engineers changing an email, and for the owner deciding what ships.

PRs: #747 (layout), #748 (content of every notification email), #749 (ops and security alerts, this
doc). Stacked in that order. Not merged and not deployed at the time of writing.

## 1. The three ways an email leaves the platform

| Path                    | Code                                                                                                                                                                                                              | Who receives                                       | Format                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------- |
| Notifications           | `NotificationService` -> `EmailChannel` -> `EmailTransport` (SES). Copy in `@eticketsgo/i18n` `emails.json` (en, fr-CA); builders in `notification-template.service.ts`; layout `email-view.ts` + `email-html.ts` | Customers, organizers, staff (by role or duty)     | HTML + text                 |
| Ops and security alerts | `OpsAlertService` (`apps/api/src/ops/alerts`) straight to the transport, throttled per kind and key in Redis                                                                                                      | `OPS_ALERT_EMAILS` only                            | HTML + text (was text only) |
| Organizer campaigns     | `campaigns/campaign-email.ts`, `campaign-transport.ts`                                                                                                                                                            | Customers who consented, per organizer and purpose | HTML + text                 |

Two notification types call `EmailChannel.deliver` directly instead of `NotificationService`:
`EMAIL_VERIFICATION_CODE` (the address is not an account yet) and `TEAM_INVITATION` (the invitee
may have no account). Same templates and transport; no notification row, policy or preference. By
design, not changed.

No other mailer exists in the code (no nodemailer, no other SES call).

## 2. Inventory

Paths relative to `apps/api/src`. "Owners" = members with ORGANIZER_OWNER; "admins" = ACTIVE users
with ADMIN or SUPER_ADMIN; "fb" = the fallback policy (email, in-app, push). Channels come from
`notifications/policy/notification-policy.ts`; SMS only through `sms-transactional.ts`.

### Customers

| Type                          | Trigger                                             | Producer                                                    | Recipient                                | Channels                                                                 |
| ----------------------------- | --------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------ |
| BOOKING_CONFIRMED             | payment captured, booking confirmed                 | payments/payments.service.ts                                | buyer (buyerEmail)                       | E, in-app, push, WhatsApp (+SMS)                                         |
| PAYMENT_FAILED                | booking payment failed                              | payments/payments.service.ts                                | buyer                                    | E, in-app, push                                                          |
| EVENT_REMINDER                | before the show                                     | notifications/producers/show-reminder.service.ts            | buyer                                    | in-app, push, WhatsApp (+SMS). No email, by policy                       |
| BOOKING_CANCELLED             | free tickets cancelled; paid booking fully refunded | refunds/refunds.service.ts                                  | buyer or guest                           | E, in-app, push. Paid path: SMS only, the refund email says it (EMAIL-3) |
| SHOW_CANCELLED                | show cancelled (fan-out per booking)                | notifications/producers/show-cancellation-fanout.service.ts | buyer; cash walk-up: organizer or seller | E, in-app, push, WhatsApp, SMS fallback                                  |
| SHOW_CHANGED                  | show time or venue changed                          | shows/shows.service.ts                                      | every affected buyer                     | E, in-app, push, WhatsApp                                                |
| REFUND_REQUESTED              | refund requested (if `notifyBuyer`)                 | refunds/refunds.service.ts                                  | buyer                                    | fb                                                                       |
| REFUND_COMPLETED              | refund settled                                      | refunds/refunds.service.ts                                  | buyer                                    | E, in-app, push, WhatsApp                                                |
| LATE_PAYMENT_UPDATE           | money captured after the booking ended              | payments/recovery/late-capture.service.ts                   | buyer                                    | E, in-app, push                                                          |
| TICKET_CHECKED_IN             | ticket scanned at the door                          | checkins/checkins.service.ts                                | ticket holder (holderEmail)              | effectively email                                                        |
| ATTENDEE_INVITED              | ticket assigned or transferred to an address        | attendees/attendees.service.ts                              | invitee                                  | effectively email                                                        |
| ATTENDEE_ACCEPTED / _DECLINED | invitee answered                                    | attendees/attendees.service.ts                              | original buyer                           | fb                                                                       |
| SHARE_CREATED                 | ticket share link sent to an address                | sharing/sharing.service.ts                                  | share recipient                          | effectively email                                                        |
| SHARE_VIEWED                  | share opened for the first time                     | sharing/sharing.service.ts                                  | share creator                            | in-app, push. No email, by policy (EMAIL-1)                              |
| GUEST_BOOKING_ACCESS          | guest asks for a booking link                       | bookings/guest-booking.service.ts                           | guest buyer                              | effectively email                                                        |
| PASSWORD_RESET_REQUESTED      | forgot password                                     | auth/auth.service.ts                                        | account holder                           | fb                                                                       |
| PASSWORD_CHANGED              | password changed or reset                           | auth/auth.service.ts                                        | account holder                           | fb (+SMS)                                                                |
| EMAIL_VERIFICATION_CODE       | sign-up or email change                             | auth/email-verification.service.ts                          | the address being verified               | email only, direct                                                       |
| SUPPORT_REQUEST_ACKNOWLEDGED  | contact form auto-reply                             | support/support-mail.service.ts                             | the reply-to typed in the form           | email only                                                               |

### Organizers

| Type                                      | Trigger                       | Producer                                  | Recipient                                 | Channels                  |
| ----------------------------------------- | ----------------------------- | ----------------------------------------- | ----------------------------------------- | ------------------------- |
| TEAM_INVITATION                           | organization invites a member | organizations/organizations.service.ts    | invitee                                   | email only, direct        |
| ORGANIZATION_APPROVED / _REJECTED         | admin decision                | organizations/organizations.service.ts    | owners                                    | fb                        |
| EVENT_APPROVED / _REJECTED                | review decision               | events/events.service.ts                  | owners                                    | fb                        |
| EVENT_NOT_SELLABLE                        | sellability sweep             | events/event-sellability-sweep.service.ts | owners (and admins for platform blockers) | E, in-app                 |
| EVENT_PAUSED_BY_ADMIN / _RESUMED_BY_ADMIN | admin pauses or resumes sales | events/events.service.ts                  | owners                                    | E, in-app                 |
| BILLING_PAYMENT_FAILED                    | plan payment failed (dunning) | billing/billing-dunning.ts                | owners                                    | E, in-app                 |
| PAYOUT_ACCOUNT_UPDATED                    | bank account changed          | payouts/payout-accounts.service.ts        | owners                                    | E, in-app                 |
| SETTLEMENT_RELEASED                       | settlement released           | payments/settlement/settlement.service.ts | active owners, by address                 | E, in-app (EMAIL-1 fixed) |
| PAYOUT_READY / PAYOUT_PAID                | payout created / paid         | payouts/payouts.service.ts                | owners                                    | E, in-app                 |

### Staff (back office)

| Type                                 | Trigger                           | Producer                                                               | Recipient                                                  | Channels                           |
| ------------------------------------ | --------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------- |
| ORGANIZATION_REGISTERED              | organizer signs up                | organizations/organizations.service.ts                                 | admins                                                     | fb                                 |
| EVENT_SUBMITTED                      | event submitted for review        | events/events.service.ts                                               | admins                                                     | fb                                 |
| PAYOUT_ACCOUNT_AWAITING_VERIFICATION | bank account needs a check        | payouts/payout-accounts.service.ts                                     | admins holding PAYOUT_MANAGE or BANK_VERIFY, not the saver | E, in-app                          |
| FEE_SCHEDULE_AWAITING_APPROVAL       | fee schedule or policy submitted  | admin/fee-schedules.service.ts, admin/platform-fee-policies.service.ts | admins holding FEE_SCHEDULE_APPROVE                        | E, in-app                          |
| FEE_SCHEDULE_DECIDED                 | approved or rejected              | same                                                                   | the submitter                                              | E, in-app                          |
| PAYMENT_DISPUTE_OPENED               | Stripe dispute webhook            | payments/dispute/dispute.service.ts                                    | active staff holding FINANCE_READ, by address              | E, in-app (EMAIL-1, EMAIL-2 fixed) |
| TRANSFER_FAILED                      | connected-account transfer failed | payments/settlement/settlement.service.ts                              | active staff holding PAYOUT_MANAGE, by address             | E, in-app (EMAIL-1, EMAIL-2 fixed) |
| SUPPORT_REQUEST_RECEIVED             | contact or help form              | support/support-mail.service.ts                                        | support inbox                                              | email only                         |

Declared but never sent: PAYMENT_DISPUTE_CLOSED, TICKET_TRANSFERRED (an audit action; an accepted
transfer sends ATTENDEE_ACCEPTED), SHARE_REVOKED (audit action only). They have templates (#748) so
they read well if anything starts sending them (EMAIL-5).

### Ops and security alerts (`OPS_ALERT_EMAILS`)

22 kinds, each with a title, severity, category, "act when" and console page in `OPS_ALERT_COPY`
(`ops/alerts/ops-alert-render.ts`). The compiler refuses a new kind without an entry.

| Category   | Kinds (title)                                                                                                                                                                                                                                                               |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Security   | Staff Access Granted / Removed / Duties Changed / Account Suspended / Account Reinstated (one kind, ADMIN_ACCESS_CHANGED, raised from the audit entry); Staff Account Locked; Possible Stolen Session; Password Guessing Detected; Sign-In SMS Budget Reached               |
| Payments   | Payment Webhook Rejected (provider); Payment Captured but Not Applied; Payment Found on an Expired Booking; Late Payment Needs Attention; Payment Reconciliation Mismatch; Finance Discrepancy Opened; Paid Booking Not Confirmed; Payment Webhook Dead-Lettered (provider) |
| Payouts    | Payout Paid by Its Verifier; Payout Bank Account Disputed; External Payout Recorded                                                                                                                                                                                         |
| Operations | Notification Delivery Failed; Pilot Sales Paused Automatically; database backup (the problem itself is the title, e.g. "Still failing: ..."); Database backups are healthy again; Redis Holds Another Environment Keys                                                      |
| Billing    | Plan Price Mismatch                                                                                                                                                                                                                                                         |

### Campaigns

Five templates (`campaigns/campaign-content.ts`): EVENT_ANNOUNCEMENT, EARLY_BIRD, UPCOMING_SHOWS,
OFFER, THANK_YOU. Sent by an organization's ORGANIZER_OWNER or ORGANIZER_MANAGER on a plan with
CAMPAIGNS_CREATE, to customers who consented to that purpose; staff can pause and release but never
send. Only the layout changed (#747); content and consent are untouched.

## 3. Findings

Severity: High = an email that does not arrive or misleads; Medium = wrong or unreadable content;
Low = tidiness.

| #   | Sev    | Finding                                                                                                                                                                                                                                                   | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F1  | High   | SETTLEMENT_RELEASED, PAYMENT_DISPUTE_OPENED, TRANSFER_FAILED and SHARE_VIEWED pass a userId but no address. The transport refuses an email with no recipient, so these emails have never been delivered (in-app still is)                                 | Fixed (feat/email-routing): addresses given; SHARE_VIEWED in-app and push only; a spec fails any new send without one                                                                                                                                                                                                                                                                                                                                                                                                                      |
| F2  | High   | Dispute and transfer-failure notices go to every ADMIN with no duty filter (a CRM agent would receive them once F1 is fixed)                                                                                                                              | Fixed (feat/email-routing): FINANCE_READ for disputes, PAYOUT_MANAGE for transfers                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| F3  | High   | SETTLEMENT_RELEASED, TRANSFER_FAILED, PAYMENT_DISPUTE_OPENED/CLOSED had no template: the email said "Notification: TYPE" and printed the payload as JSON                                                                                                  | Fixed #748: real templates; the generic fallback never prints JSON                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| F4  | High   | Ops and security alerts were text only, led by the alert code, with account ids, a bare UTC time and no severity                                                                                                                                          | Fixed #749 (section 6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| F5  | Medium | Off-brand blue and grey layout; a fixed 600px card clipped on phones; no Terms or Privacy link                                                                                                                                                            | Fixed #747                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| F6  | Medium | Internal ids in customer copy (`{ticketId}` in attendee and share messages, payout "version 3", refund ids)                                                                                                                                               | Fixed #748: "your ticket"; ids and versions in a small "Reference" block                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| F7  | Medium | Currency codes in payout-account and fee-schedule subjects                                                                                                                                                                                                | Fixed #748: a "Payout currency" row in words                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| F8  | Medium | ".." after a reason that already ends in a full stop; the reset link swallowed its full stop ("password: It works once")                                                                                                                                  | Fixed #748                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| F9  | Medium | Producers do not send fields an email needs: SHOW_CHANGED has no previous time, LATE_PAYMENT_UPDATE no time zone, SETTLEMENT_RELEASED no currency, disputes no amount or booking, attendee and share messages no event title, BOOKING_CANCELLED no amount | Part fixed in EMAIL-4 (bookings, events, attendees): SHOW_CHANGED sends `previousStartsAt` (Was/Now rows); LATE_PAYMENT_UPDATE sends `timeZone`; attendee and share messages send `eventTitle`. SETTLEMENT_RELEASED sends currency and event title; PAYMENT_DISPUTE_OPENED sends amount, currency, booking reference, event title and reason; TRANSFER_FAILED sends organizer, event, amount, currency and a plain reason (stacked EMAIL-4 money PR). BOOKING_CANCELLED amount and cancellation reasons stay open: no stored reason exists |
| F10 | Medium | refunds.service.ts sends one BOOKING_CANCELLED with `channels: ['sms']`, so that cancellation is never emailed                                                                                                                                            | Fixed (feat/email-routing): no second email; the refund email says the booking is cancelled                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| F11 | Medium | An ops alert amount of 8 or more digits in minor units (Rs 1 lakh and up) was redacted as a phone number                                                                                                                                                  | Fixed #749: amounts with a currency show as money                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| F12 | Medium | Ops alert guidance was cut at 300 characters, mid-sentence                                                                                                                                                                                                | Fixed #749                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| F13 | Low    | Previews covered 24 of 44 notification types and no alerts                                                                                                                                                                                                | Fixed: every type, both locales, India and USA, variants; every alert kind                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| F14 | Low    | Three declared types are never sent                                                                                                                                                                                                                       | Decided: reserved, documented in the catalog (section 10); not removed                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| F15 | Info   | EVENT_REMINDER has no email by policy; verification code and team invitation bypass NotificationService by design                                                                                                                                         | No change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

## 4. Layout (`email-html.ts`)

- **Brand:** ivory page `#F6F2EA`, white card, ink `#16130F` text and button, gold `#B8955A` top
  rule and wordmark dot, link `#84652F`. Contrast: body and muted text pass WCAG AA on white and on
  the panel `#FAF7F1`. Text wordmark, no remote images, so nothing is blocked by "load images".
- **Structure, in order:** wordmark; eyebrow (optional, e.g. "Security alert - Production");
  heading; notice (optional, coloured by tone with its meaning in words: info, success, caution,
  critical); either the catalogue sentence or a short lead plus a facts panel (label and value rows,
  stacked on phones); further titled sections; one CTA button with its URL printed under it;
  technical or reference block in small type; footer.
- **Footer:** why the reader got it, help link, Terms and Privacy (locale-aware, on the help URL's
  origin), the operating company for the reader's market (DeepTrics Software Solutions Private
  Limited in India, DeepTrics LLC in the US), copyright and site.
- **Clients:** tables and inline styles only; fluid card (`width:100%; max-width:600px`) wrapped in an
  Outlook-only fixed 600px table; dark mode via `prefers-color-scheme` (ink page, dark card, gold
  button) for clients that support it; `lang` and `dir` set; preheader hidden.
- **Text part:** always sent; the same facts as "Label: value" lines.
- **Safety:** every dynamic value through `escapeHtml`; every link through `safeHref` (http and
  https only) and built from the configured site origins (`redirectUrl`, `adminConsoleLink`).

## 5. Content rules

1. Say what happened, why the reader got it, and whether they must act, before any detail.
2. A person, event or organization by name; never an internal id in the readable part. Ids, versions
   and codes go in the reference block, only where the reader is allowed to see them.
3. Money through the payload's currency in that market's grouping (`₹1,23,456.78`, `$4,500.00`);
   never a currency guessed from the country.
4. Times with the zone named: the event's zone for a show, the recipient's context otherwise. Alerts
   give UTC, IST and US Eastern/Pacific in one line, with the day named where it differs.
5. A field the producer did not send is left out, never invented.
6. Plain ASCII copy in English templates (house rule); fr-CA uses French typography.
7. Transactional and security mail carries no marketing.
8. Never: a password, token, code after use, full card or UPI data, a client IP, a secret, an
   infrastructure detail beyond the environment name.

## 6. Ops and security alerts (#749)

- **Subject:** `[ETicketsGo <APP_ENV>] <Title>`, e.g. `[ETicketsGo PRODUCTION] Staff Access
Granted`. The prefix keeps APP_ENV exactly as configured, as it always has, so existing inbox
  filters keep matching (owner decision 2026-12-08). The body names the environment as a word
  (Production, UAT, QA, Local).
- **Body:** eyebrow "<Category> alert - <Environment>", the title, a notice with severity and when
  to act ("High severity. Action required only if this was not expected."), the details, "What to do",
  a button to the right console page, then the technical reference (alert type, audit action,
  environment code, ISO time, ids).
- **Staff access** (granted, removed, duties changed, suspended, reinstated) shows the staff member,
  their email, role now, duties now in words (the staff screen's labels, now shared from
  `@eticketsgo/shared-types`), duties added and removed, who made the change, and the reason typed
  with it. "What to do" separates an expected change from an unexpected one. The first-admin
  bootstrap says "the platform itself".
- **Who may be named (decision, 2026-12-08):** names and emails appear only for back-office
  accounts, only in the staff-access and lockout alerts, which go only to `OPS_ALERT_EMAILS`.
  `OpsAlertService` looks the accounts up itself (bounded to 4 s; ids only if it fails); the address
  copied into the audit entry is never what is mailed. A customer is never looked up or named (a
  stolen-session alert stays an id). The log line is rendered without the names. A reason typed by
  staff is redacted (emails and phone numbers stripped) where the alert is built, because listeners
  and the Sentry bridge see the alert object.
- **Unchanged:** which events alert, throttle windows and keys, the repeat count, recipients, SES
  tags, the never-throw contract and the audit rows.

## 7. Coverage

| Area                    | Types or kinds             | HTML + text | en + fr-CA          | India + USA             | Preview                                               | Tests                                                                              |
| ----------------------- | -------------------------- | ----------- | ------------------- | ----------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Customer notifications  | 20                         | yes         | yes                 | yes where money or time | every type and variant                                | `email-content.spec.ts` walks type x locale x market x variant                     |
| Organizer notifications | 13                         | yes         | yes                 | yes                     | yes                                                   | same                                                                               |
| Staff notifications     | 8                          | yes         | yes                 | yes                     | yes                                                   | same, plus the payout-account specs                                                |
| Never-sent types        | 3                          | yes         | yes                 | n/a                     | yes                                                   | same                                                                               |
| Ops and security alerts | 22 kinds, 6 staff variants | yes         | English (ops inbox) | money and time          | every kind, staff variants with long names and markup | `ops-alert-render.spec.ts`, `ops-alert.service.spec.ts`, `security-alerts.spec.ts` |
| Campaigns               | 5                          | yes         | yes                 | n/a                     | yes                                                   | `campaign-email` specs                                                             |
| Layout                  | 1                          | yes         | yes                 | operator per market     | all of the above                                      | `email-html.spec.ts`                                                               |

Run the previews (nothing is sent): `cd apps/api && npm run email:preview -- <folder>` writes 359
files: every notification type, every alert kind (with a `.txt` for the text part), every campaign
template, and an `index.html`.

## 8. What was checked, and what was not

- Checked: rendered in Chromium at 375-390px and 600-640px, by screenshot, for the layout, a
  sample of every content group and the alerts (long names, markup in names and reasons, Indian
  and US money, missing fields). Unit tests as listed. Nothing was sent to anybody.
- **Not checked in a real mail client:** Gmail (web and app), Outlook (desktop Word engine and
  web), Apple Mail and iOS Mail, and dark mode in each. See section 12 (EMAIL-7).

## 9. Recipient routing (EMAIL-1, EMAIL-2, owner-approved 2026-12-08)

The rule: an email goes to a named address; a money or security notice goes only to the people
whose role or duties let them act on it, never to every admin. Staff duties are read the way the
permission guard reads them (`staffHolding` in `notifications/admin-audience.service.ts`: active
ADMIN or SUPER_ADMIN, holding every duty asked for; a super admin holds all).

| Notice                 | Before                              | Now                                                     | Why these people                                     |
| ---------------------- | ----------------------------------- | ------------------------------------------------------- | ---------------------------------------------------- |
| SETTLEMENT_RELEASED    | owners, no address: inbox only      | active organization owners, by address                  | their money; owners, as every other payout notice    |
| TRANSFER_FAILED        | every ADMIN, no address             | active staff holding PAYOUT_MANAGE, by address          | the duty that opens the settlement pages and retries |
| PAYMENT_DISPUTE_OPENED | every ADMIN, no address             | active staff holding FINANCE_READ, by address           | the duty that opens the dispute queue                |
| SHARE_VIEWED           | sharer, no address: inbox only      | sharer, inbox and push; no email by policy              | activity, not an action; an email per view is noise  |
| REFUND_COMPLETED       | buyer; booking end said by SMS only | buyer; the same email now says the booking is cancelled | one email per refund; no duplicate confirmation      |

Not changed, and why: approval queues (ORGANIZATION_REGISTERED, EVENT_SUBMITTED) still go to every
active admin: they are review work, not money or security, and every admin reviews today. The
organizer is not told of a dispute: a chargeback is a cardholder's complaint, and whether
organizers should hear of it is a product decision (proposed: yes, amount and booking only, once
EMAIL-4 carries them). Duplicates: each notice keeps its dedupe key (settlement, dispute and refund
ids), and each person appears once per fan-out.

## 10. Notification catalog and permanent guards

`docs/design/NOTIFICATION-CATALOG.md` (generated: `cd apps/api && npm run notifications:catalog`)
lists every type with its purpose, trigger, recipients, where the address comes from, channels,
required fields, importance, privacy class, status and test coverage. The source is
`notifications/catalog/notification-catalog.ts`, a Record over the enum: a new type does not compile
without an entry. `catalog/notification-catalog.spec.ts` fails when:

- a type has no entry, or an entry names an email address while policy allows no email (or the
  reverse);
- a sample payload lacks a required field, or a producer file does not name its type;
- any direct `send`/`sendCritical` of a type with an email leg has no `toEmail` (the EMAIL-1 bug);
- a reserved type is sent;
- the generated catalog is stale.

Raw JSON can no longer reach an email: the generic fallback prints no payload, and
`templates/email-content.spec.ts` fails for a type without a template.

**Never-sent types (EMAIL-5), decided, not removed:**

| Type                   | Finding                                                                        | Proposed decision                                                       |
| ---------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| PAYMENT_DISPUTE_CLOSED | Missing business notice: a lost dispute reverses money and nobody is told      | LIVE on feat/email-payloads-money: FINANCE_READ staff, once per outcome |
| TICKET_TRANSFERRED     | Obsolete: an accepted transfer already sends ATTENDEE_ACCEPTED; audit action   | Remove in a later clean-up (enum shared with stored rows)               |
| SHARE_REVOKED          | Reserved: the sharer revoked it; the viewer needs nothing (link stops working) | Keep reserved; remove with TICKET_TRANSFERRED                           |

## 11. Privacy and security verification (2026-12-08)

- Staff names and emails appear only in staff-access and lockout alerts, sent only to
  OPS_ALERT_EMAILS; looked up from the database for back-office accounts only; the log line is
  rendered without them (`ops-alert-render.spec.ts`, "privacy").
- Customers are never named in alerts; reasons and summaries pass `redactForOps`.
- Alert triggers, severity words, grouping (throttle key and window), escalation and audit
  records are unchanged; the subject keeps `[ETicketsGo <APP_ENV>]` for inbox filters.
- Console links come only from ADMIN_WEB_URL (`adminConsoleLink`); the admin console requires
  sign-in, MFA where armed and the duty for the page, so a forwarded alert opens nothing.
- Routed notices: disputes and transfer failures reach only staff with the duty for the page the
  notice points to; a CRM-only or bare ADMIN account receives neither
  (`notifications/notification-routing.spec.ts`).

## 12. Real mail-client check (EMAIL-7)

Not certified. Chromium screenshots are not a client check, and no client has been checked yet.
The kit:

1. `cd apps/api && npm run email:preview -- <dir>` (renders; writes HTML and text).
2. `EMAIL_SAMPLE_ALLOWLIST=<approved inbox> npm run email:send-samples -- <dir> --to <approved
inbox>` prints the 21 samples; add `--send` to send them through the configured transport (SES on
   QA). It refuses production and any address not in the allowlist, and sends fixtures only.
3. Open each in: Gmail web and Android or iOS app; Outlook desktop (Word engine) and Outlook web;
   Apple Mail (macOS) and iOS Mail; each in light and dark mode; and the text part (view source
   or a text-only client).
4. Per sample, check: brand bar and gold accent, card width on a phone, button tap size and link
   target, facts panel alignment, money (Rs/INR, $/USD) and time with its zone, footer company per
   market, Terms and Privacy links, no clipped content ("[Message clipped]" in Gmail is over 102 KB),
   readable dark mode, alt text and reading order with a screen reader where available.

Needs the owner: the approved company test inbox address(es), and a person (or a rendering
service account such as Litmus or Email on Acid) to look at the results in each client.

## 13. Open items (also in the launch tracker)

EMAIL-4 (fields the producers do not send; two PRs in review), EMAIL-5 (PAYMENT_DISPUTE_CLOSED
now sent on WON, LOST or WARNING_CLOSED, approved in principle 2026-12-08; in review), EMAIL-7 (real-client check; needs approved inboxes and a reviewer).
EMAIL-1, EMAIL-2 and EMAIL-3 are fixed on feat/email-routing.
