# Marketing email: sender, footer, unsubscribe and suppression

Owner decisions of 2026-10-27. Campaigns stay OFF (`CAMPAIGNS_ENABLED=false`) until the owner
switches them on; nothing here sends anything by itself.

## Sender

- `MARKETING_EMAIL_FROM` is `updates@eticketsgo.com` once SES has verified it (domain identity
  plus DKIM). Until then nothing may assume it. The From header reads
  `"<Organizer> via ETicketsGo" <updates@eticketsgo.com>`.
- `SES_MARKETING_CONFIGURATION_SET` keeps marketing bounces and complaints apart from ticket mail.
- STAGING and PRODUCTION refuse a campaign without both. LOCAL, DEV, QA and UAT fall back to
  `EMAIL_FROM` and `SES_CONFIGURATION_SET`, and the console says so.

## Footer postal address (per country)

The footer names the DeepTrics entity for the SENDING ORGANIZER's registered country and prints
that entity's verified business mailing address:

| Organizer country | Entity named                                 | Variable                      |
| ----------------- | -------------------------------------------- | ----------------------------- |
| India             | DeepTrics Software Solutions Private Limited | `MARKETING_POSTAL_ADDRESS_IN` |
| Anything else     | DeepTrics LLC (the platform operator, US)    | `MARKETING_POSTAL_ADDRESS_US` |

Fallback rules (`campaignFooterAddress`):

1. The variable for that entity's country.
2. Only if it is unset: the old single `MARKETING_POSTAL_ADDRESS`, when it exists.
3. Never the other country's address.
4. Every environment (LOCAL, DEV, QA, UAT, STAGING, PRODUCTION): neither set, or a value that
   is not a complete postal address, means the campaign is refused at review, at send and
   before each message (the worker pauses the campaign with `POSTAL_ADDRESS_MISSING`).
5. There is no placeholder fallback. Tests put an address in their own config fixtures.

No address is written in code or in this document. Only a verified address goes in the variable.

## Unsubscribe

- Every campaign carries two signed links in the footer: "Unsubscribe from <organizer>" (that
  organizer only) and "Unsubscribe from all marketing email" (every organizer and ETicketsGo
  marketing). Neither stops tickets, receipts, sign-in codes or refunds.
- The RFC 8058 one-click `List-Unsubscribe` header stays organizer-scoped.
- "All marketing" withdraws ETicketsGo marketing consent, withdraws every organizer consent the
  person has, and writes a MARKETING-scope suppression. An opt-in from the person's own account
  lifts that suppression and re-opens only what they grant again.
- `UNSUBSCRIBE_SIGNING_SECRET` signs the links. STAGING and PRODUCTION refuse to send a campaign
  (and refuse to sign a link) without it: there is no fallback to `JWT_ACCESS_SECRET` there.
  Elsewhere the key may be derived from `JWT_ACCESS_SECRET`. Rotating the secret breaks every
  link already sent, so set it once per environment and keep it.

## Complaints and bounces

`SuppressedDestination.scope`:

| Event                                  | Scope       | Stops                                        |
| -------------------------------------- | ----------- | -------------------------------------------- |
| Hard bounce, invalid, provider block   | `ALL`       | every email, tickets included (address dead) |
| SMS STOP                               | `ALL`       | that channel                                 |
| Spam complaint                         | `MARKETING` | every campaign and ETicketsGo marketing      |
| "Unsubscribe from all marketing email" | `MARKETING` | the same                                     |

Essential transactional messages (tickets, booking confirmations, receipts, OTP and sign-in
codes, password resets, refunds) read only `ALL` rows. Rows are never deleted; a lift records who
and when. Complaints recorded before this change were moved to `MARKETING` by the migration,
keeping their reason, provider and dates.

## Guest checkout choices

Owner decision 2026-12-14. A guest (no account) sees two optional boxes under the name and
email fields at checkout. Both start unticked. Neither is needed to buy, and neither is part of
accepting the terms.

| Box                                                | Purpose stored      | Scope               |
| -------------------------------------------------- | ------------------- | ------------------- |
| "Email me once after the event to ask how it was." | `FEEDBACK_REQUESTS` | ETicketsGo          |
| "Email me about new events from <organizer>."      | `ORGANIZER_UPDATES` | that organizer only |

There is no separate ETicketsGo newsletter today (no MARKETING-class notification exists), so
the only marketing a guest can choose is the selling organizer's campaign email.

- The words live in `packages/shared-types/src/guest-communication-choices.ts`, versioned
  (`guest-checkout/v1`). The storefront shows them and the API stores the exact text shown. A
  wording change is a new version; never edit a published one.
- Recorded by `POST /bookings/guest/:id/communication-choices`, sent by the confirmation page
  once the booking is CONFIRMED, with the checkout session (strictly bound). The address comes
  from the booking. Only ticked boxes are written: one `CommunicationConsent` row each, with
  source `guest-checkout`, time, `bookingId`, `wordingVersion`, `wordingText`, `locale`, and an
  audit entry. Unpaid holds record nothing, so typing a stranger's address signs nobody up.
- A guest choice never lifts a suppression: an earlier unsubscribe or complaint stays in force.
- Organizer news is recorded only on a PAID booking. A free booking costs nothing, so it would let
  anybody sign a stranger up; the storefront does not offer that box on a free event.
- The same stop rule holds for organizer news: if the address turned that organizer's news off
  on its own (the follow screen, an unsubscribe link), a guest tick is not recorded, so campaigns
  and the follow screen stay off. Only the person's own signed-in choice turns it back on.
- When the organizer-news tick is not saved (nothing was paid, for example a full-discount code,
  or a stop stands), the confirmation page says so in one line; tickets are not affected.
- The "How was it?" tick counts only for the event it was ticked on. A stop (the unsubscribe
  link, one-click, or the account setting) stands over every guest tick, before or after it;
  only the person's own signed-in setting turns these emails back on. Guest ticks never decide
  anything for an account.
- Language must be `en` or `fr-CA`. One row per booking and purpose (unique index).
- Account deletion removes "How was it?" requests (and any rating or comment) on the guest
  bookings it anonymises, as it does for the account's own.
- Rollback: an older API cannot read a "How was it?" row with no account. Keep
  `FEEDBACK_REQUESTS_ENABLED` off until rolling back past this release is no longer needed.
- Withdrawal: the footer link and the one-click `List-Unsubscribe` header in each email, as for
  account holders. Tickets, receipts, refunds and event changes are sent whatever is chosen.
- Account holders keep their settings page. Difference: for an ACCOUNT, "How was it?" emails
  default to yes (no row = yes, PR #788); for a GUEST, no row = no.
- The Android app has no guest checkout (it books only for a signed-in account), so it has no
  boxes.
