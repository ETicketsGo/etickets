# Automated organizer payouts

Status: built on `feat/automated-payouts` (PR #828), extended on `feat/razorpay-linked-accounts`
(Razorpay linked accounts created through the API, default-on opt-in, carried amounts below Rs 1
paid once). On QA only. OFF in PROD.

The organizer's share of an event is held until the event has finished and its holding period
has passed. The provider then pays it out on its own: Stripe Connect in the USA, Razorpay Route
in India. Nobody approves it and nobody makes a bank transfer. Manual payouts and early
payouts stay as exceptions.

## 1. What already existed (reused, not rebuilt)

| Piece                                                                                                                                               | Where                                                                   | Used for                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------- |
| `Settlement` per event and currency, with the ledger fields `grossSalesMinor`, `refundsMinor`, `disputesMinor`, `releasedMinor`, `transferredMinor` | `apps/api/src/payments/settlement/settlement.service.ts`                | The one record that says what an event owes the organizer      |
| Settlement lifecycle `SETTLEMENT_TRANSITIONS` / `canTransitionSettlement`                                                                           | `packages/shared-types/src/marketplace.ts`                              | Every status change goes through it                            |
| `SettlementTransferAttempt` (written before the provider call, REQUESTED/SENT/FAILED/UNKNOWN)                                                       | settlement.service                                                      | Idempotent Stripe transfers, replay gate                       |
| `SettlementReversalAttempt`                                                                                                                         | settlement.service                                                      | Refunds and disputes after a transfer                          |
| Hold rule: event COMPLETED or ARCHIVED, not cancelled, last session ended more than the hold ago; per-event `payoutHoldDays` override 0-30          | `apps/api/src/payouts/payouts.service.ts`, `payout-settings.service.ts` | The same rule now decides when an automatic payout is due      |
| `Payout` + `PayoutAllocation` (manual bank payouts)                                                                                                 | `apps/api/src/payouts/`                                                 | Manual path; events claimed by a provider are excluded from it |
| `PAYOUT_EXECUTION_ENABLED` kill switch                                                                                                              | settlement.service                                                      | Still the master switch                                        |
| Admin alert path (`TRANSFER_FAILURE_AUDIENCE`, notifications)                                                                                       | settlement.service                                                      | Failure alerts to the operator                                 |

## 2. What changed

Schema (additive migration `20261223090000_automated_payouts`):

- `Settlement.payoutMode` MANUAL | AUTOMATIC. Set once, when the settlement is created. A settlement
  is AUTOMATIC only if, at that moment, the platform flag is on and the organization has opted in
  for that provider with a verified account. Existing settlements stay MANUAL forever.
- `Settlement.transferConfirmedAt`, `autoAttempts`, `nextAutoAttemptAt`, `autoAlertedAt`.
- `OrganizerPaymentAccount.automaticPayoutsAt` / `automaticPayoutsById` (per-org opt-in, audited).
- `RouteTransfer` (one row per Razorpay payment, unique on `paymentId` and `providerTransferId`).

Code:

- `automatic-payout-rules.ts` (pure): who may be AUTOMATIC, retry backoff (30 min, 60 min, then
  stop and alert; 3 attempts), what cover blocks a release, organizer-facing state, payout-setup
  status.
- `automatic-payout.service.ts`: the worker job (`automatic-payouts`, every
  `AUTOMATIC_PAYOUT_EVERY_MS`, default 15 min). Each run: lift dispute holds that are resolved;
  release due settlements; confirm Stripe transfers that were accepted but not yet confirmed;
  recover UNKNOWN attempts by asking Stripe; reconcile Route transfers.
- `route-transfer.service.ts`: Razorpay Route. On payment success a transfer is created from the
  payment with `on_hold: true`. At release time each held transfer is released with
  `PATCH /v1/transfers/:id {on_hold:false}`, only if the held total equals the ledger payable.
  Refunds before release reverse the held transfer; refunds after release reverse the released one.
- Stripe: `createTransfer` reports `confirmed` when the transfer has a `balance_transaction`;
  new `getTransferState` looks a transfer up by id, or by transfer group + destination + amount +
  `metadata.settlementId`. Webhooks `transfer.created` / `transfer.updated` confirm it.
- A settlement is PAID only on provider confirmation (`transferConfirmedAt`), from the webhook or
  from the reconciliation read.
- Super Admin on the settlement page: Hold, Release hold, Pay now (skips the remaining hold only;
  the event must have finished and not be cancelled; recent MFA). No second person needed.
- Super Admin on the organization payouts page: per-provider "Automatic payouts" On/Off.
- Organizer payouts page: "Automatic payouts" card with each event's state (Held until, Paying,
  Paid, Retrying, Needs attention, Held by ETicketsGo, Event cancelled).

### Razorpay linked accounts created for the organizer (2026-12-17)

Organizers no longer create a linked account in the Razorpay dashboard or type an `acc_` id.

- `linked-account-request.ts` (pure, unit-tested) builds the Razorpay Route v2 requests from what
  the organizer already saved: legal name, legal form (mapped to `business_type`), registered
  address (state in capitals), finance contact email and phone, GSTIN (the business PAN is read
  out of it, characters 3-12) or PAN, and the newest VERIFIED rupee bank account (decrypted with
  `bank-secret.ts` only for the call). It lists what is missing in plain words with where to fix
  it (approval, address, phone, verified bank...).
- One small form on the organizer Payouts page asks only for what we do not hold: what the
  business does (category/subcategory, default `media_and_entertainment` / `ticketing`), the
  business PAN when no GSTIN/PAN was saved, the owner's (individual, proprietor; required) or
  signatory's (optional) name, email and personal PAN, and acceptance of Razorpay's terms.
- `RazorpayLinkedAccountService` runs the four steps, recording each id as it succeeds so a
  resubmission continues where the last one stopped: `POST /v2/accounts` ->
  `POST /v2/accounts/:id/stakeholders` -> `POST /v2/accounts/:id/products {product_name: route}`
  -> `PATCH /v2/accounts/:id/products/:pid {settlements, tnc_accepted}`. A claim column
  (`routeSubmittingAt`) stops two clicks creating two accounts. Account creation has no
  idempotency key at Razorpay: a lost answer is recovered from Razorpay's "already exists ...
  acc_X" refusal, and that id is adopted only if no other organization owns it.
- `needs_clarification`: the product's `requirements[]` are stored as field + reason only and
  shown in plain words ("Razorpay asked us to correct your business's PAN. Check it and send the
  form again."). Resubmitting edits the account and stakeholder and re-sends the bank details;
  it never creates a second account.
- Status is read back from Razorpay, never taken from a webhook body: on page load, on the
  webhooks `product.route.activated|needs_clarification|under_review` and
  `account.activated|under_review|needs_clarification|updated`, and by the automatic payout job
  for accounts still waiting (a missed webhook costs one run).
- Privacy: PANs and the account number are sent to Razorpay and never stored by us, never
  audited, never logged (Razorpay error text is passed through `redactValues`).
- The organizer endpoint that took a typed id (`POST .../razorpay/account`) is gone. A Super Admin
  can still connect an existing id: admin organization payouts page > Automatic payouts >
  Override (`POST /admin/settlements/organizations/:id/razorpay-linked-account`, recent MFA).
- Checklist: `payoutSetupStatus(bank, automatic, routeSetup)` adds `automaticSetup` (state,
  summary, next action) beside the bank account; the "Payout setup" item shows it. It never
  changes the item's state or the paid-ticket gate.

### Automatic payouts are the default (2026-12-17)

`shouldOptInAutomatically` + `optInVerifiedAccounts`: with the platform switches on, an APPROVED
organization whose provider account is verified is switched to automatic payouts without anyone
pressing a switch - Stripe: charges and payouts enabled and the `transfers` capability `active`
(new `transfersActive` column, read from `account.updated` / status refresh); Razorpay: Route
product `activated` and `RAZORPAY_ROUTE_ENABLED`. Runs every automatic payout job and right after
a provider status change. Only settlements created afterwards are AUTOMATIC (unchanged rule), so
existing manual settlements stay manual. A Super Admin OFF is remembered
(`automaticPayoutsOffAt`) and the job never switches that organizer back on; Super Admin ON clears
it. With the switches off (PROD today) nothing is switched on.

Note for the PROD flag decision: when `PAYOUT_EXECUTION_ENABLED` and `AUTOMATIC_PAYOUTS_ENABLED`
are turned on, every approved organizer with a verified provider account is switched on at the
next job run (today: DeepTrics Idaho, Stripe, once its `transfersActive` has been read). Their
existing settlements stay manual.

### Defect found and fixed during the audit

The release gate that stops a provider transfer when a manual payout already covers the event
compared the payout currency (upper case, `INR`) to the settlement currency (lower case, `inr`).
It never matched, so the gate never fired. Example on PROD: Stitch and Spills has an APPROVED
settlement and a PAID manual payout for the same event; with execution on, a staff release could
have paid it twice. The gate now matches either case and is allocation-aware.

### Defect found on QA and fixed

A refused Stripe transfer was retried under the same idempotency key (and, after review, a
replay now reuses exactly the key of an attempt that may have sent money; two such keys, or one
older than 23 hours, block for a person). Stripe stores the refusal
for that key and replays it for 24 hours, so every automatic retry within a day failed with the
original error even after the cause was fixed. Now a FAILED attempt (a definite refusal, nothing
moved) makes the next attempt use `<key>_retry<n>`; an attempt that may have sent money keeps
the original key, so replay safety is unchanged.

## 3. The invariant

Every unit of organizer revenue belongs to exactly one settlement path, and is paid at most once.

- An event's money is either on the manual path (Payout ledger) or the provider path
  (`payoutMode = AUTOMATIC`, or a claimed status). `providerClaimedSettlementWhere()` is the one
  definition; the payout generator, mark-paid and payout membership all use it, so an AUTOMATIC
  event never appears in a manual payout, even before its transfer.
- A provider release is refused when any manual payout covers the event (direct, allocated, or a
  legacy unallocated org-wide payout created after the settlement).
- Stripe: one transfer attempt row written before the call, idempotency key from the settlement,
  replay gate, UNKNOWN attempts never retried blindly (looked up first).
- Route: one `RouteTransfer` per payment (unique), released once, release only when held total
  plus the shares too small to hold equals the ledger payable.
- Route shares below Razorpay's 100 paise minimum (`TOO_SMALL` rows) are paid in ONE direct
  transfer from the platform balance (attempt key `route_topup_<settlementId>`, never resent
  after a lost answer, paid only once Razorpay reports it settled). When their sum is also below
  the minimum it is CARRIED as `Settlement.owedBelowMinimumMinor`.
- Carried amounts accumulate per organizer (same linked account and currency, released
  settlements only) and are added to the organizer's next below-minimum transfer once own +
  carried reaches Rs 1. Exactly once: the transfer attempt (`includedCarryMinor`) and the claim of
  every carried settlement it includes (`carryPaidByAttemptId`, conditional on nobody else
  having claimed it) are written in ONE transaction before Razorpay is called. A definite refusal
  gives every claim back (carried again, never dropped); a lost answer keeps them claimed and
  blocks for a person (never paid twice). The organizer page says "carried" until then and
  "paid with a later payout" after.
  Limit: a carry is paid only together with another below-minimum share; an organizer whose
  later events have no tiny shares keeps a carried amount (under Rs 1 in total) until one does.
- Stripe: no minimum for a transfer to a connected account is documented (payouts to the bank
  are in Stripe's hands; standard USD minimum is $0.01), so nothing is carried on Stripe.
- Tested in `automatic-payouts.integration-postgres.spec.ts` (37 tests) and
  `razorpay-linked-account.integration-postgres.spec.ts` (8 tests, faithful fake of the v2 API),
  real Postgres.

## 4. R1-R8 status

| Id  | Defect                                                 | Status                                                                   |
| --- | ------------------------------------------------------ | ------------------------------------------------------------------------ |
| R1  | Reversal only when status was TRANSFERRED              | Fixed earlier; gated on a provider transfer id                           |
| R2  | Adapter status ignored                                 | Fixed; outcome union (ACCEPTED / REFUSED / INDETERMINATE)                |
| R3  | Failed reversal left no state                          | Fixed; `SettlementReversalAttempt`                                       |
| R4  | Webhook reversal did not decrement                     | Fixed; `applyTransferEvidence`, r4 certification spec                    |
| R5  | Partial reversal released the event to the manual path | Fixed; REVERSED is a claimed status                                      |
| R6  | Status set without `canTransition`                     | Fixed; new automatic approve also goes through `canTransitionSettlement` |
| R7  | Hard-coded COMPLETED                                   | Fixed                                                                    |
| R8  | Reversal idempotency key                               | Fixed; key from the pre-increment refund total; Route uses the refund id |

## 5. Flags

| Variable                                                                    | Service     | QA                                            | PROD                                            |
| --------------------------------------------------------------------------- | ----------- | --------------------------------------------- | ----------------------------------------------- |
| `PAYOUT_EXECUTION_ENABLED`                                                  | api, worker | true                                          | unset (off)                                     |
| `AUTOMATIC_PAYOUTS_ENABLED`                                                 | api, worker | true                                          | unset (off)                                     |
| `AUTOMATIC_PAYOUT_EVERY_MS`                                                 | worker      | 120000                                        | unset (15 min)                                  |
| `RAZORPAY_ROUTE_ENABLED`                                                    | api, worker | unset (Route not enabled on the test account) | unset                                           |
| `PLATFORM_EARNINGS_SWEEP_ENABLED`                                           | api, worker | true                                          | unset (off)                                     |
| `PLATFORM_EARNINGS_SWEEP_EVERY_MS`                                          | worker      | 600000                                        | unset (1 hour)                                  |
| `PLATFORM_SWEEP_RESERVE_BPS` / `_RESERVE_FIXED_MINOR` / `_MIN_PAYOUT_MINOR` | api, worker | defaults                                      | defaults (500 / 0 / 100)                        |
| `STRIPE_CONNECT_WEBHOOK_SECRET`                                             | api         | QA Connect test endpoint secret               | unset until the owner adds the Connect endpoint |

With the flags on, a verified approved organizer is opted in automatically (Super Admin can turn
one off and it stays off), and only settlements created after the opt-in are automatic.

## 6. Existing records

Existing records never auto-transfer: their settlements stay MANUAL (the mode is set only at
creation). Checked on PROD read-only with `scripts/finance/automatic-payout-eligibility.sql`:

- Stitch and Spills: Rs 5,535.00 PAID manually; stays manual.
- Rotaract: Rs 4,030.00 PENDING manual payout; stays manual.
- Only one organization on PROD has a verified provider account (DeepTrics Idaho, Stripe).
- `payoutMode` does not exist on PROD yet (migration not deployed).

Run it: `psql ... -f scripts/finance/automatic-payout-eligibility.sql` (it sets
`default_transaction_read_only = on` itself).

## 7. Payout setup read model (for the onboarding checklist)

`GET /api/organizers/:organizerId/payments/payout-setup` (organizer OWNER or MANAGER):

```json
{
  "organizationId": "...",
  "automaticPayoutsAvailable": true,
  "providers": [
    {
      "provider": "stripe",
      "status": "NOT_STARTED | IN_PROGRESS | ACTION_REQUIRED | VERIFIED",
      "requirementsDue": ["..."],
      "automaticPayouts": false,
      "start": { "method": "POST", "path": "/api/organizers/:id/payments/stripe/onboarding-link" }
    },
    {
      "provider": "razorpay",
      "status": "...",
      "requirementsDue": [],
      "automaticPayouts": false,
      "start": { "method": "POST", "path": "/api/organizers/:id/payments/razorpay/linked-account" }
    }
  ]
}
```

`GET /api/organizers/:organizerId/payments/automatic-payouts` lists the org's AUTOMATIC
settlements with an organizer-facing state. web-kit: `api.organizerPayments.payoutSetup(orgId)`
and `api.organizerPayments.automaticPayouts(orgId)`.

### Onboarding checklist and the paid-ticket gate (#827)

`payoutSetupStatus(bankAccounts, automaticProviders)` in
`apps/api/src/organizations/payout-setup-status.ts` is what the checklist and the
PAYOUT_SETUP_REQUIRED gate now read. A verified bank account still wins. Without one, an
organization that a provider pays automatically (platform switches on, Super Admin opted it in,
provider account verified; `automaticPayoutProviders` applies the same rule a new settlement
uses) is VERIFIED, summary "Paid automatically through Stripe". With the switches off (PROD
today) the list is empty and the bank-account rule is exactly as before.

`GET|POST /api/organizers/:organizerId/payments/razorpay/linked-account` (GET: OWNER or MANAGER;
POST: OWNER): the Razorpay account's state, the next step, what will be sent (no account number
or PAN), what is missing, and the form. web-kit: `api.organizerPayments.razorpayLinkedAccount`
and `submitRazorpayLinkedAccount`.

## 8. Provider requirements and owner steps

### 8.1 What Stripe documents (read 2026-12-17)

| Question                                                                                               | Stripe's answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Source                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payout schedule options                                                                                | `manual` (nothing leaves the balance unless asked), `daily` (paid out `delay_days` after the charge), `weekly` (chosen weekdays), `monthly` (chosen days 1-31). Schedule only controls when payouts are sent, not when pending funds become available.                                                                                                                                                                                                                                                                                                     | [Payouts](https://docs.stripe.com/payouts), [Manage payout schedule](https://docs.stripe.com/connect/manage-payout-schedule)                                    |
| Creating a payout                                                                                      | `POST /v1/payouts` from the available balance; "Your Stripe balance must cover the payout amount", otherwise an Insufficient Funds error. With several balance source types the payout must name `source_type`. Manual payouts typically arrive in 1-4 business days (US same-day possible before 5 pm ET, up to 10 a day).                                                                                                                                                                                                                                | [Create a payout](https://docs.stripe.com/api/payouts/create), [Payouts](https://docs.stripe.com/payouts)                                                       |
| Why the schedule matters for us                                                                        | "Automatic payouts can interfere with transfers that don't have a defined `source_transaction`." A transfer that exceeds the available balance fails and "Stripe doesn't automatically retry failed transfer requests".                                                                                                                                                                                                                                                                                                                                    | [Separate charges and transfers](https://docs.stripe.com/connect/separate-charges-and-transfers)                                                                |
| `source_transaction`                                                                                   | Ties a transfer to one charge: the request succeeds even before the charge settles, the money becomes available to the organizer when the charge's funds do; amount must not exceed the charge, currency must match. We transfer one total per event (many charges), so we do not use it and need the money in the available balance.                                                                                                                                                                                                                      | same page, "Transfer availability"                                                                                                                              |
| How long money may stay in the platform balance before transfer                                        | No separate limit is documented for separate charges and transfers. Stripe asks platforms to hold funds only "when there's a clear purpose and a commitment to transfer them ... when an event occurs or a precondition is satisfied" (our case: the event plus the hold). For compliance Stripe "can hold funds in reserve" for a period by business country: United States 2 years, Thailand 10 days, all other countries 90 days; the same periods bound manual payouts on connected accounts. Our longest hold is the event date plus at most 30 days. | [Connect account balances, Hold funds](https://docs.stripe.com/connect/account-balances), [Manual payouts](https://docs.stripe.com/connect/manual-payouts)      |
| Cross-border                                                                                           | Separate charges and transfers are supported in the listed regions (US yes, India no). Cross-border transfers only between the US, Canada, UK, EEA and Switzerland; otherwise platform and connected account must be in the same region. A US platform paying US organizers is fine.                                                                                                                                                                                                                                                                       | [Separate charges and transfers](https://docs.stripe.com/connect/separate-charges-and-transfers)                                                                |
| Connect fees (platform pays; QA's Express account shows `controller.fees.payer = application_express`) | $2 per monthly active account (an account that received a payout to its bank that month); 0.25% + 25c per payout to an organizer's bank; Instant Payouts 1%; cross-border payouts from 0.25%; 1099 e-file $2.99 (IRS) + $1.49 (state). Payouts from the platform's own balance to our bank carry no Connect fee.                                                                                                                                                                                                                                           | [Connect pricing](https://stripe.com/connect/pricing)                                                                                                           |
| Minimum amounts                                                                                        | Payouts: "typically one base unit of the local currency"; US table: 0.01 USD. Below the minimum the money stays in the balance. No separate minimum for transfers is stated on the pages above.                                                                                                                                                                                                                                                                                                                                                            | [Payouts](https://docs.stripe.com/payouts)                                                                                                                      |
| Connected-account bank payouts                                                                         | Each connected account pays out on its own schedule (Express default: daily, 2-day delay in the US). The events `payout.paid` / `payout.failed` for a connected account reach only a **Connect** webhook endpoint (`event.account` set), which has its own signing secret. A payout's balance transactions can be listed by `payout` for automatic payouts only.                                                                                                                                                                                           | [Manage payout schedule](https://docs.stripe.com/connect/manage-payout-schedule), [Balance transactions](https://docs.stripe.com/api/balance_transactions/list) |

Checked on the QA test account (2026-12-17): a manual `POST /v1/payouts` works even with a daily
schedule (`po_1Unlhz2W0PwCkcw5y98LRfUF`, paid at once in test mode). So Stripe does not stop us
creating payouts; it is the automatic schedule that would sweep organizer money, which is why
the sweep refuses to run unless the schedule is manual.

### 8.2 Recommended setting

- **Platform account payout schedule: Manual.** Not a delay: any automatic schedule (daily with a
  delay, weekly, monthly) pays out the WHOLE available balance, including organizer money held
  for events weeks away, and the next organizer transfer then fails with `balance_insufficient`.
- **ETicketsGo receives its own earnings automatically** through the platform earnings sweep
  (8.3), once a day, never touching organizer money.
- **Connected accounts (organizers): keep Stripe's default automatic daily schedule.** After our
  transfer, Stripe pays the organizer's bank by itself; we only track it (8.4).
- Sweep settings: `PLATFORM_SWEEP_RESERVE_BPS=500` (5% of the last 90 days of Stripe sales, net
  of refunds), `PLATFORM_SWEEP_RESERVE_FIXED_MINOR=0`, `PLATFORM_SWEEP_MIN_PAYOUT_MINOR=100`
  ($1.00). Raise the reserve if disputes grow.

### 8.3 Platform earnings sweep (built, flag `PLATFORM_EARNINGS_SWEEP_ENABLED`, default off)

Worker job `platform-earnings-sweep` (every `PLATFORM_EARNINGS_SWEEP_EVERY_MS`, default 1 hour)
pays out at most once per currency per UTC day:

    company funds = Stripe AVAILABLE balance (pending never counted)
                  - organizer money still in it:
                      AUTOMATIC settlements held (PENDING/HELD/BLOCKED) and due (not yet transferred),
                      MANUAL settlements not covered by a PAID manual payout,
                      captured Stripe payments not yet in a settlement,
                      Stripe payments started but not yet recorded as succeeded
                        (PROCESSING / AUTHORIZED with a PaymentIntent; counted in full)
                  - buyer refunds requested/approved/processing
                  - reserve (fixed + bps x last 90 days of sales)
    never below zero; paid only when >= the minimum.

- Code: `apps/api/src/payments/treasury/` (`platform-earnings-rules.ts` pure rules,
  `stripe-money-position.service.ts` liabilities, `platform-earnings-sweep.service.ts` the job,
  `stripe-treasury.client.ts` the only Stripe calls: balance, balance settings, payouts).
- Every term is an over-estimate of what is owed (a legacy manual payout without allocations does
  not count as paying; organizer money still pending in Stripe is subtracted in full), so an
  error can only leave too much in Stripe. One consequence: when PROD switches from daily to
  manual, the manual-path money already swept to the bank is still counted as owed until those
  manual payouts are marked paid, so the sweep pays less (never more) until then.
- Refuses and alerts (`PLATFORM_PAYOUT_ATTENTION`) when the schedule is not manual.
- Refuses and alerts while any Stripe `WebhookEvent` is FAILED or DEAD_LETTER, or RECEIVED /
  PROCESSING for longer than `PLATFORM_SWEEP_WEBHOOK_STALE_MINUTES` (default 30): a charge whose
  webhook was not handled is in the balance but in no liability, so it would read as company money.
  Age never clears a dead letter. The alert names the blocking event ids and links to Admin >
  Finance reconciliation, where "Stripe events holding the earnings sweep" lists them with two
  Super Admin actions (fresh MFA code, reason, audited): **Retry** runs the event through the
  processor again with fresh attempts (processed clears it), **Mark reviewed** closes it as
  IGNORED without applying it. For a payment, refund, dispute or transfer event, Mark reviewed is
  refused unless Stripe (read live) and our record already agree on a final state (PaymentIntent
  succeeded and our payment captured, or no money taken on either side; refunded amounts equal;
  dispute won/lost/warning_closed on both; transfer net amount equal); otherwise Retry. Super
  Admin is checked in the database (active account), not only in the token. A PROCESSING row
  counts as abandoned after 60 minutes untouched.
- One `PlatformPayout` row per provider + currency + day (unique), written before Stripe is called;
  its key is Stripe's idempotency key. A lost answer is looked up by `metadata.etg_sweep_key`,
  never re-sent. Confirmed by `payout.paid` / `payout.failed` on the platform endpoint and by a
  read on the next run; a failure alerts.
- Tests: `platform-earnings-rules.spec.ts` (incl. a 5,000-case property test that what stays in
  Stripe always covers organizers + refunds + reserve), `platform-earnings-sweep.integration-postgres.spec.ts`.

### 8.4 Organizer bank step (transfer is not bank)

A transfer (`tr_`) puts money in the organizer's Stripe account. Settlement PAID keeps its #828
meaning (transfer confirmed). Separately, `ConnectedAccountPayout` records each connected-account
payout from Connect webhooks `payout.*` (event.account set) and, for missed webhooks, from a read
in the same hourly job (only while automatic payouts are on). For automatic payouts it reads which
transfers the payout carried. The organizer Payouts page shows per event: "Transferred to your
Stripe account", "On the way to your bank, expected <date>", "Paid to your bank on <date>", or the
failure reason. Admin > Finance reconciliation > Money position shows the totals.

Events from a connected account (`account` set, Connect endpoint) are acted on only for
`payout.*` and `account.updated`; every other type (a checkout or payment_intent event, say) is
recorded IGNORED and never confirms, refunds or settles anything. A Connect-signed event without
an account is refused. Connected `payout.*` events are recorded only while automatic payouts are
on, so with the flags off PROD behaves as before.

### 8.5 Owner steps (Stripe live dashboard)

1. Settings > Payouts (platform account): schedule **Manual**. Do this before turning on
   `PAYOUT_EXECUTION_ENABLED` / `AUTOMATIC_PAYOUTS_ENABLED`.
2. Developers > Webhooks > platform endpoint `https://api.eticketsgo.com/api/payments/webhooks/stripe`:
   events `transfer.created`, `transfer.updated`, `transfer.reversed`, `transfer.failed`,
   `payout.paid`, `payout.failed`, `payout.canceled`, `payout.updated`.
3. Developers > Webhooks > Add endpoint, "Events on Connected accounts", same URL, events
   `payout.created`, `payout.updated`, `payout.paid`, `payout.failed`, `payout.canceled`,
   `account.updated`; put its signing secret in PROD api `STRIPE_CONNECT_WEBHOOK_SECRET`.
4. Each organizer finishes Stripe onboarding (Express account, `transfers` capability active).
5. Release this code, set `PLATFORM_EARNINGS_SWEEP_ENABLED=true` on PROD api + worker (reserve
   defaults apply), then the payout flags and per-org opt-in as before (owner decision; the
   standing release gate still applies).

### 8.6 Razorpay (India): same principle, no code

Razorpay settles the platform's captured payments to the platform bank automatically (its own
settlement cycle). With Route, each organizer's share is transferred from the payment with
`on_hold: true` at capture, so it is no longer part of the platform's settlement; only the
platform's own share (fees) settles to the company bank. Organizer money is released by us after
the hold (`PATCH on_hold:false`). So ETicketsGo already receives only its own earnings
automatically; no sweep is needed. Until Route is live, India organizer money is in the platform
settlement and is paid manually, as today.

Razorpay Route (India) - owner steps:

1. Ask Razorpay support to enable Route on the account, test and live (Dashboard > Account &
   Settings, or a support ticket), and accept Route's pricing. Ask them in the same ticket to
   enable direct transfers from the account balance (POST /v1/transfers), which the
   below-minimum top-up uses. Probed on the QA test account 2026-12-17: `POST /v2/accounts`
   answers 403 "Access is forbidden", `GET /v2/accounts/:id` 404, `GET /v1/transfers` 400 "The
   requested URL was not found on the server": Route is not enabled there.
2. Dashboard > Account & Settings > Webhooks: on the existing endpoint tick `transfer.processed`,
   `transfer.failed`, `transfer.reversed`, `settlement.processed`, `product.route.activated`,
   `product.route.needs_clarification`, `product.route.under_review`, and if offered
   `account.activated`, `account.under_review`, `account.needs_clarification`, `account.updated`.
3. Set `RAZORPAY_ROUTE_ENABLED=true` (api, worker), then the two payout flags. Organizers then
   fill in the form on their Payouts page; nobody types account ids.
4. Platform fee stays 2% FLAT. Route's transfer fee is a cost to ETicketsGo (below).

What Razorpay's documentation says (checked 2026-12-17; the account's pricing plan can differ):

| Topic                  | Finding                                                                                                                                                                                                                                                      | Source                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Transfer fee           | 0.25% of the transferred amount + 18% GST, charged to the PLATFORM balance (worked example: Rs 900 transfer costs Rs 2.66). "Based on pricing plan": confirm on the live account. The fee must be covered by the platform balance when the transfer is made. | https://razorpay.com/docs/payments/route/transfer-fees-example/                                                                |
| Minimum transfer       | 100 paise (Rs 1). The same page's error text says Rs 100; treat Rs 1 as the API rule and confirm in test mode once Route is on.                                                                                                                              | https://razorpay.com/docs/api/payments/route/direct-transfers/                                                                 |
| Hold                   | `on_hold: true` with no `on_hold_until` holds indefinitely; no maximum hold is documented. Released with PATCH `on_hold: false`.                                                                                                                             | https://razorpay.com/docs/api/payments/route/direct-transfers/                                                                 |
| Settlement cycle       | Linked accounts settle on T+2 working days after release, whatever the platform's own cycle.                                                                                                                                                                 | https://razorpay.com/docs/payments/route/linked-account/                                                                       |
| Linked account KYC     | Penny test of the bank account takes about a minute (bank accounts settle in test mode too, UPI only live); Razorpay's compliance review takes 5-7 working days. activation_status: requested, under_review, needs_clarification, activated, suspended.      | https://razorpay.com/docs/payments/route/faqs/ , https://razorpay.com/docs/api/payments/route/product-configuration-entity/    |
| Business types and KYC | individual / not_yet_registered: owner PAN; proprietorship: owner PAN; registered types: business PAN (+ GST); bank account for all. Business PAN 4th letter C/H/F/A/T/B/J/G/L; personal PAN 4th letter P. One stakeholder per Route account.                | https://razorpay.com/docs/payments/route/integration-guide/ , https://razorpay.com/docs/api/payments/route/create-stakeholder/ |
| Create account         | `email`, `phone` (8-15), `legal_business_name` (4-200), `business_type`, `profile.category` / `subcategory`, `profile.addresses.registered` (street1/2 <= 100, state 2-32, 6-digit PIN, country IN). `reference_id` max 20.                                  | https://razorpay.com/docs/api/payments/route/create-linked-account/                                                            |
| Reversals              | Partial and multiple reversals allowed, minimum Rs 1, need balance on the linked account.                                                                                                                                                                    | https://razorpay.com/docs/api/payments/route/reverse-a-transfer/                                                               |
| Direct transfers       | From the platform balance, an on-demand feature Razorpay Support enables.                                                                                                                                                                                    | https://razorpay.com/docs/api/payments/route/direct-transfers/                                                                 |
| Webhooks               | `transfer.processed`, `transfer.failed`, `settlement.processed`, `product.route.under_review`, `product.route.needs_clarification`, `product.route.activated`; `account.*` events are documented for VPA linked accounts.                                    | https://razorpay.com/docs/webhooks/route/                                                                                      |
| Stripe minimums        | No documented minimum for a transfer to a connected account; bank payouts' minimum is one base unit ($0.01). Instant payouts $0.50.                                                                                                                          | https://docs.stripe.com/payouts , https://docs.stripe.com/payouts/instant-payouts                                              |

## 9. Known gaps

- Razorpay Route, including linked-account creation, is implemented and unit/integration tested
  against a fake that follows the documented v2 API, but not live-verified (Route not enabled on
  the test account). Do not call it production ready. First live account: watch the request
  bodies Razorpay refuses (state spelling, `reference_id` length, stakeholder PAN rules).
- Razorpay "document_missing" requirements cannot be answered from our form; the organizer is
  told to contact support.
- A carried amount under Rs 1 waits for the organizer's next below-minimum share (see 3).
  Carries are matched on the linked account: after a Super Admin connects a different account,
  older carries are not picked up automatically. A below-minimum transfer with no answer keeps
  its carries claimed until a person resolves it in Razorpay. Neither can pay twice; both need
  a person to settle by hand.
- Bank change: saving or disputing the rupee bank account pauses automatic Route payouts
  (account RESTRICTED) until the organizer sends the form again with the new verified account;
  Razorpay then pays into it. The checklist and Payouts page say so.
- Razorpay disputes on Route payments: the dispute deduction is not reversed from the held
  transfer automatically; the release refuses (held total no longer equals payable) and alerts.
- Unified finance does not show AUTOMATIC events as a separate class yet (the admin Money
  position does, for Stripe).
- Organizer bank step: a MANUAL connected-account payout's transfers cannot be listed (Stripe
  lists balance transactions by payout for automatic payouts only), so such a payout is recorded
  but the event keeps showing "Transferred to your Stripe account".

## 10. QA evidence (Stripe TEST, 2026-12-17)

Organization Treasure Valley Live (`cmwkxpxax006wqjw7sloqb3me`), Stripe Express account
`acct_1Ucpl3F9tYQDuXZb`, opted in by Super Admin at 10:02 UTC. Each event: one short session,
per-event hold 0 days (admin early release with reason), bought by `customer1` through Stripe
Checkout with test card 4000000000000077 (D: 4000000000000259). Worker job every 2 minutes.

| Case                                                 | Event / settlement                                          | What happened                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Provider ids                                                                                                                            |
| ---------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Pay, finish, hold, transfer, confirm, paid           | E `cmxrf6g5b003fyuudg8sdtivw`                               | Event completed 10:41, transferred $60.00 at 10:44:01 by the job, confirmed the same second (`balance_transaction` present). Organizer page: Paid                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `tr_1UncAG2W0PwCkcw5wnd1l09P`                                                                                                           |
| Cancel before release                                | C `cmxreiurh002f6rb11sgqqvp9` / `cmxrejijt003ud1cxgd708ccu` | Organizer cancelled the event; refund $27.59 completed (`re_3UnbhB2W0PwCkcw50ReZgncJ`); settlement never transferred. Organizer page: Event cancelled, $0.00                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | none (correct)                                                                                                                          |
| Refund after transfer: partial, second partial, full | F `cmxrfah61000hdpdo1bmvl2da`                               | $60.00 transferred 10:46:01. Three refunds of $20.00 approved one by one: ledger `transferredMinor` 6000 -> 4000 -> 2000 -> 0, `refundsMinor` 0 -> 6000; Stripe shows the transfer fully reversed. Keys `reverse_<settlement>_0/_2000/_4000`                                                                                                                                                                                                                                                                                                                                                                                              | `tr_1UncCC2W0PwCkcw5o0tm8Gwl`; reversals `trr_1UncCQ2W0PwCkcw598GtqeKC`, `trr_1UncCj2W0PwCkcw53R0cdvzv`, `trr_1UncCv2W0PwCkcw5C4GEiAmn` |
| Dispute                                              | D `cmxrekymw0007yuudcx22t64z` / `cmxrelwr1001syuudk00sexg5` | Dispute opened at payment, settlement BLOCKED "Open payment dispute" and stayed blocked after the event completed. Evidence `winning_evidence` submitted; dispute WON; next run lifted the hold (audit SETTLEMENT_HOLD_LIFTED 10:30:00) and transferred $25.00 (10:30:01)                                                                                                                                                                                                                                                                                                                                                                 | `du_1Unbiy2W0PwCkcw58Eromsx2`, `tr_1Unbwj2W0PwCkcw59FfxLQHz`                                                                            |
| Reconciliation fixes a missed webhook                | D                                                           | Fault injected on the QA DB only: `transferConfirmedAt` cleared (as if the confirmation never arrived). The next run read the transfer from Stripe and confirmed it again (10:34:00, audit SETTLEMENT_TRANSFER_CONFIRMED, source RECONCILIATION)                                                                                                                                                                                                                                                                                                                                                                                          | `tr_1Unbwj2W0PwCkcw59FfxLQHz`                                                                                                           |
| Failed transfer and retry                            | B `cmxreel5u001rd1cxwx1tfry1` / `cmxrei0at002md1cxxcwnziq3` | Real failure: platform test balance too low, `balance_insufficient` at 10:22; FAILED, attempt 1, next try 10:52, no alert yet. Balance topped up (`ch_3Unbq22W0PwCkcw50UaTGsak`). The 10:54 retry failed AGAIN with the same error although $275 was available: Stripe replays a stored refusal for a reused idempotency key. Fixed in this PR (new key after a definite refusal, integration test added). After the fix was deployed, the third automatic try at 11:56:01 used key `settlement_<id>_0_retry2` and transferred $50.00, confirmed the same second, autoAttempts reset; no alert was needed (`tr_1UndHw2W0PwCkcw5ZYAzxzuB`) |

Super Admin exceptions, event G `cmxrginpf0009w91pgro1lvfa` / settlement `cmxrgjm4g001dw91poef36cab`
(platform hold 7 days, no override): the event completed at 11:19 and the job left it unpaid.
Super Admin then put it on hold (BLOCKED), released the hold (ELIGIBLE) and used Pay now: one
person, recent MFA, transferred $15.00 and confirmed at 11:23:04 (`tr_1Uncm42W0PwCkcw5EPxSKQKx`).
Audit: SETTLEMENT_BLOCKED, SETTLEMENT_ELIGIBLE, SETTLEMENT_APPROVED, SETTLEMENT_TRANSFERRED, each
with the admin as actor.

After the review fixes (QA on `fa99bd4f`, 13:05-13:10 UTC):

- Event I `cmxrkc9np002msz79tnxtyzys` (dispute `du_1UneEb2W0PwCkcw5693PCcgr`): while the
  dispute was open, Release hold and Pay now were both refused (409, "disputed and the dispute
  is still open"). After it was won the job paid it (`tr_1UneRY2W0PwCkcw5jXmTmjQ7`).
- Event H `cmxrkaxez000zsz79w6xkpcvm` (7-day hold): Super Admin hold, release hold (now recent
  MFA + active Super Admin), Pay now: `tr_1UneRZ2W0PwCkcw5VJJTxG9o`, confirmed.
- Route changes (refunds before the hold, unconfirmed transfers, lost disputes, paid only when
  settled) are covered by integration tests only; Route is not enabled on the test account.

Screens checked: admin settlement page for an automatic settlement (failed with next try, hold
0 days from the event override, Pay now and Block, no manual "Pay organizer" button); admin
organization page Automatic payouts toggle; organizer Payouts page "Automatic payouts" card
(Paid / Retrying / Event cancelled / Disputed, and the amount taken back after refunds).

Razorpay Route: not verified live. Route endpoints answer "URL not found" on the test account.

### Platform earnings sweep and bank step (QA, Stripe TEST, 2026-12-17, PR #831)

QA api/worker on `1453b900`, admin-web/organizer-web on `d2b57363`; `PLATFORM_EARNINGS_SWEEP_ENABLED=true`,
`PLATFORM_EARNINGS_SWEEP_EVERY_MS=600000`, reserve defaults (5%, min $1.00).

- Schedule guard: with the QA test platform schedule still `daily`, the 21:30 UTC run paid nothing
  and raised `PLATFORM_PAYOUT_ATTENTION` (OPS-J6YQX4). The QA test platform schedule was then set
  to `manual` (`POST /v1/balance_settings`) and the test balance topped up with a $700 charge that
  belongs to no booking (`ch_3UnmFy2W0PwCkcw50ESr4Dx5`), i.e. company money.
- Before the run (21:30:39): available $861.36; organizer liabilities $573.00 (manual unpaid
  $249.00, payments not yet in a settlement $324.00); open buyer refunds $22.00; reserve $47.84
  (5% of $956.75); company funds $218.52.
- 21:40:00 run: `PlatformPayout` `cmxs31r130081h2vel6tbah5c`, $218.52, key
  `etg_platform_sweep_stripe_usd_2026-12-17`, Stripe `po_1UnmP72W0PwCkcw5P98k2JHa`; confirmed
  PAID by webhook `evt_1UnmP72W0PwCkcw5V2G7GJxV` (payout.paid) 2 s later; audit
  PLATFORM_PAYOUT_CREATED / PLATFORM_PAYOUT_PAID.
- After: available $642.84 = organizer liabilities $573.00 + refunds $22.00 + reserve $47.84
  exactly; organizer liabilities unchanged; company funds $0.00. Later runs the same day: already
  swept, no second payout.
- Connect endpoint `we_1Unlyy2W0PwCkcw522Jm4LbJ` (test, Events on connected accounts) created,
  its secret in QA `STRIPE_CONNECT_WEBHOOK_SECRET`; payout events added to the platform endpoint.
  Test payout on Treasure Valley Live's account (`po_1UnmJ7F9tYQDuXZbp0ckdVep`, $1.00, manual):
  `payout.created`/`payout.paid` verified with the Connect secret and recorded in
  `ConnectedAccountPayout` (organization mapped, status paid, no transfer list because Stripe lists
  items for automatic payouts only).
- Transfer-to-payout linkage checked against Stripe data: on test account `acct_1TwWne2W0PWTQN6V`
  the automatic payout `po_1UB2OU2W0PWTQN6Vt61O9CyI` lists a payment `py_...` whose
  `source_transfer` is `tr_3UAweG2W0PwCkcw50HPAGvxx`, which is what the code reads.
- Organizer Payouts page (Treasure Valley Live): each paid event now also says "Transferred to your
  Stripe account. Stripe pays it to your bank on its schedule." Its first automatic Stripe payout
  (daily, 2-day delay) had not happened yet; the hourly job reads it when it does.
- Admin > Finance reconciliation shows the Money position card (USD) with the same figures.
