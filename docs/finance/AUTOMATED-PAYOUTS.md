# Automated organizer payouts

Status: built on `feat/automated-payouts` (PR #828). On QA only. OFF in PROD.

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
  the minimum it is recorded as `Settlement.owedBelowMinimumMinor` and shown on the admin and
  organizer pages as "Paid, Rs0.xx below the provider minimum is carried", to be paid by hand.
- Tested in `automatic-payouts.integration-postgres.spec.ts` (31 tests, real Postgres).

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

| Variable                    | Service     | QA                                            | PROD           |
| --------------------------- | ----------- | --------------------------------------------- | -------------- |
| `PAYOUT_EXECUTION_ENABLED`  | api, worker | true                                          | unset (off)    |
| `AUTOMATIC_PAYOUTS_ENABLED` | api, worker | true                                          | unset (off)    |
| `AUTOMATIC_PAYOUT_EVERY_MS` | worker      | 120000                                        | unset (15 min) |
| `RAZORPAY_ROUTE_ENABLED`    | api, worker | unset (Route not enabled on the test account) | unset          |

Even with the flags on, nothing pays out until an organization is opted in by Super Admin, and only
settlements created after the opt-in.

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
      "start": { "method": "POST", "path": "/api/organizers/:id/payments/razorpay/account" }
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

## 8. Provider requirements and owner steps

Stripe Connect (USA):

1. Stripe Dashboard > Settings > Payouts: set the platform payout schedule to manual, or add a
   delay longer than the hold. With daily automatic payouts the platform balance is swept to the
   bank and transfers fail for lack of funds (they retry 3 times, then alert).
2. Each organizer finishes Stripe onboarding (Express account, `transfers` capability active).
3. Turn on `PAYOUT_EXECUTION_ENABLED` and `AUTOMATIC_PAYOUTS_ENABLED` on PROD api and worker
   (owner decision; the standing release gate still applies).
4. Super Admin > Payouts > organization > Automatic payouts > Stripe: On.
5. Webhook endpoint must include `transfer.created`, `transfer.updated`, `transfer.reversed`.

Razorpay Route (India):

1. Ask Razorpay to enable Route on the account (test and live). On the QA test account the Route
   endpoints answer "URL not found", so Route is not enabled.
2. Create a linked account per organizer (KYC, bank account, penny test until `activated`).
   Creating linked accounts from saved legal and bank details is not built yet; today the
   organizer's linked account id is entered (existing flow).
3. Webhooks: `transfer.processed`, `transfer.failed`, `transfer.reversed`, `settlement.processed`.
4. Set `RAZORPAY_ROUTE_ENABLED=true`, then the two payout flags, then opt the organization in.
5. Fees: Route charges a transfer fee on top of the gateway fee. Platform fee stays 2% FLAT.

## 9. Known gaps

- Razorpay Route is implemented and unit/integration tested but not live-verified (Route not
  enabled on the test account). Do not call it production ready.
- Razorpay disputes on Route payments: the dispute deduction is not reversed from the held
  transfer automatically; the release refuses (held total no longer equals payable) and alerts.
- Unified finance does not show AUTOMATIC events as a separate class yet.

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
