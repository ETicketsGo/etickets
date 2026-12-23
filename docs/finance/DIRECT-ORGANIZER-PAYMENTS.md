# Direct organizer payments: evaluation

Status: evaluation and a request/approval record only. Nothing in this document is switched on.
Written 2026-12-23 in answer to organizer feedback asking for "direct organizer payments".

Provider facts were checked against official Stripe and Razorpay documentation on 2026-12-23
(links in each section). Anything not confirmed there is marked **confirm with provider / CA /
counsel**.

## 1. The short answer

Organizers asked to be paid directly. That covers two different things, and they should not
be confused:

- **Earlier settlement**: ETicketsGo still collects the money, still checks every booking, and
  still handles refunds. Only the organizer's share moves sooner. This is a small change to
  timing in code we already have.
- **Direct collection**: the organizer becomes the business the buyer pays (merchant of record,
  or "settlement merchant"). That moves refunds, chargebacks and tax duties onto the organizer,
  and changes our fee collection and accounting. It is a big change and needs provider, CA and
  counsel sign-off.

**Recommendation.** Keep model 1 (paid after the event) as the default for everyone. Offer
model 2 (earlier settlement) as a pilot to a few proven organizers once the provider steps in
section 8 are done, with a reserve kept back until the event is over. Do not build model 3
(direct collection) now: the Razorpay side needs a different product (Partners / sub-merchant,
not Route), and both markets need CA and counsel answers on GST, TCS and US sales tax first.

What was built now: organizers can **ask** for model 2 or 3 from their Payouts page, and the
Super Admin can approve or reject. An approval is recorded only ("Approved - not switched on
yet. We switch it on after testing with your payment provider."). No payment, settlement, payout
or fee code reads it. See section 9.

## 2. The three models side by side

|                                     | 1. Standard (today)                                 | 2. Earlier settlement                                        | 3. Direct collection                                                     |
| ----------------------------------- | --------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Who the buyer pays                  | ETicketsGo                                          | ETicketsGo                                                   | The organizer (through their provider account)                           |
| Merchant of record                  | ETicketsGo                                          | ETicketsGo                                                   | Organizer (Stripe direct charges), or settlement merchant (on_behalf_of) |
| When the organizer gets their share | After the event + hold days                         | Sooner: at capture, on a date, or before the event           | At capture, less our fee                                                 |
| Who checks the booking              | ETicketsGo                                          | ETicketsGo                                                   | ETicketsGo (must stay so; the booking still goes through our checkout)   |
| Refund money comes from             | Platform balance (organizer share not paid out yet) | Platform first, then pulled back from the organizer          | Organizer's account                                                      |
| Chargeback loss lands on            | Platform (recovered from the unpaid share)          | Platform, recovered by reversal if the organizer has balance | Organizer (direct charges); platform (destination charges)               |
| Our fee                             | Kept from the gross before payout                   | Kept from the gross before transfer                          | application_fee_amount (Stripe) / partner commission (Razorpay)          |
| Buyer protection if cancelled       | Strong: we still hold the money                     | Weaker: money may already be with the organizer              | Weakest: depends on the organizer refunding                              |
| Code change                         | none                                                | small to medium                                              | large                                                                    |

## 3. Model 1: platform collects, pays after the event (default, unchanged)

How it works today: ETicketsGo is merchant of record. Stripe Connect uses **separate charges and
transfers**: the charge is on the platform account, and after the event (status COMPLETED or
ARCHIVED) and the hold days in `PayoutSetting`, a transfer goes to the organizer's connected
account. Razorpay Route makes a transfer from each captured payment with `on_hold: true`; the
hold is released only after the event, and only if the held total equals what the ledger says
is payable (`route-transfer.service.ts`, `docs/finance/AUTOMATED-PAYOUTS.md`). Manual bank
payouts use the payout ledger. Automatic payouts stay behind `PAYOUT_EXECUTION_ENABLED` and
`AUTOMATIC_PAYOUTS_ENABLED`, which are off by default.

- **Fees**: our booking fee and processing fee are taken from the gross before the organizer's
  share is computed. Nothing changes.
- **Refunds and cancellations**: refunds come out of money we still hold. A cancelled event never
  pays out (see `settlement.service.ts`, cancellation cost policy).
- **Disputes**: the platform is debited; an open dispute blocks the event's settlement
  (`OPEN_DISPUTE_STATUSES`, `DISPUTE_BLOCK_REASON`).
- **Taxes**: India GST on our fee as today (`docs/finance/INDIA-GST-CLASSIFICATION.md`); US as
  in `us-all-in-pricing`. As merchant of record we already carry the ticket-sale tax position.
- **Reconciliation**: one ledger (payout allocation + settlements), unchanged.
- **Buyer protection**: strongest. We hold the money until the show has happened.

## 4. Model 2: earlier settlement (platform still collects)

ETicketsGo stays merchant of record and keeps checking every booking. Only the time the
organizer's share moves changes.

### Razorpay Route (India)

- Route transfers can be created on the order (at order creation, API only, INR only, no partial
  payments), from a payment after capture, or directly from balance.
  [Transfer funds](https://razorpay.com/docs/payments/route/transfer-funds-to-linked-accounts.md),
  [Create transfers (orders)](https://razorpay.com/docs/api/payments/route/create-transfers-orders.md)
- `on_hold: true` holds settlement to the linked account; `on_hold_until` (Unix time) releases it
  at a set time; leaving it out holds it until released. The hold can be changed later by API or
  Dashboard. (same pages;
  [Schedule settlement](https://razorpay.com/docs/payments/route/schedule-settlement.md))
- We already transfer at capture with `on_hold: true`. Earlier settlement for Razorpay therefore
  means **releasing the hold earlier** (for example a part at a set date, or with
  `on_hold_until`), or transferring with `on_hold: false`. No new money movement is needed.
- Linked accounts settle on the main account's schedule and cannot be shorter than it; Razorpay
  pages are not consistent on this (one also says 2 working days). **Confirm with provider.**
  [Linked account](https://razorpay.com/docs/payments/route/linked-account.md)
- Restrictions: INR only; total transfers cannot exceed the captured amount; a minimum transfer
  of INR 1.00 (**confirm with Razorpay**: not on the pages cited here); the linked account must
  be activated (a penny test is reported but not on the cited pages: **confirm with Razorpay**)
  and transfers are blocked while it is in verification; VPA settlements capped at Rs 1 lakh per transfer. **Route eligibility needs
  domestic turnover over Rs 40 lakh (or exports over Rs 5 lakh) in FY25 or FY26; accounts that
  did not qualify lost Route from 1 January 2026.** This is a gating question for us: **confirm
  with Razorpay that our account keeps Route.**
  [Route FAQs](https://razorpay.com/docs/payments/route/faqs.md)

### Stripe Connect (USA)

- We use separate charges and transfers. A transfer can be made before the charge's funds are
  available by passing `source_transaction`; it then settles when the charge's funds become
  available. With asynchronous payment methods (for example ACH or SEPA debits) Stripe says to
  wait for `charge.succeeded` before transferring. Transfers can be reversed fully or partly, but only
  up to the connected account's balance.
  [Separate charges and transfers](https://docs.stripe.com/connect/separate-charges-and-transfers)
- Earlier settlement means **creating the transfer before the event** (all or part of the
  organizer share), instead of after it.

### Effects

- **Our fees**: unchanged. We transfer the organizer's share only, after our fees, as today.
- **Refunds and cancellations after money moved**: the refund still comes from the platform
  balance, then we pull the organizer's share back: Stripe transfer reversal (needs balance on the
  connected account), Razorpay reversal of the transfer (full or partial, needs linked-account
  balance) or `reverse_all` on a full refund (not allowed on partial refunds).
  [Route refunds](https://razorpay.com/docs/payments/route/refund.md),
  [Route reversals](https://razorpay.com/docs/payments/route/reversal.md).
  If the organizer has already withdrawn the money, the reversal fails and **the platform carries
  the loss** until it is recovered from later payouts. For a cancelled event this can be the whole
  ticket value.
- **Disputes**: still debited to the platform. Recovery is by reversal, which can fail as above.
- **Taxes**: unchanged in principle, because we stay merchant of record and our fee is the same.
  Paying earlier does not change the GST point of supply for our fee, but **confirm with CA**
  that earlier transfers do not change TCS / TDS timing for us as an e-commerce operator.
- **Reconciliation**: the ledger has to show money paid before the event as an advance against
  that event, so the post-event settlement nets it off. Our existing `PayoutAllocation`,
  `Settlement` and `RouteTransfer` rows can carry this, with a new "advance" state.
- **Buyer protection**: weaker. Mitigations: keep a reserve (for example 30-50% held until the
  event), only for organizers with a track record (the eligibility rules in section 9), cap the
  advance per event, and stop advances while any dispute is open.

### What our code would have to change

- A per-organization settlement option read by `settlement.service.ts` and
  `automatic-payout.service.ts` (release before `COMPLETED` for an approved organization, with a
  reserve percentage), and the payout ledger treating an advance as part of the event's payout.
- Razorpay: a release at a date (or `on_hold_until`) instead of only after the event; Stripe: a
  transfer before the event with `source_transaction`.
- Refund and cancellation paths must always attempt the reversal and raise an operator task if it
  fails; the cancellation cost policy must say who carries an unrecoverable advance.
- Finance overview and organizer statements must show advances.

## 5. Model 3: direct collection (organizer is merchant or settlement merchant)

### Stripe Connect (USA)

- **Direct charges**: the charge is created on the connected account, so the organizer is the
  business on the charge. Refunds and disputes reduce the connected account's balance. Stripe
  fees can be charged to the connected account or the platform. Our fee is
  `application_fee_amount` (positive, below the charge, capped at the captured amount). On a
  refund, `refund_application_fee=true` gives our fee back; otherwise the organizer carries that.
  [Direct charges](https://docs.stripe.com/connect/direct-charges),
  [Charge types](https://docs.stripe.com/connect/charges)
- **Destination charges with `on_behalf_of`**: the connected account is the settlement merchant
  (its statement descriptor, address and phone; its country and currency for settlement), but
  **the platform is still debited for Stripe fees, refunds and chargebacks**. Our fee is either
  `application_fee_amount` or a smaller `transfer_data[amount]`. A refund with
  `reverse_transfer=true` pulls the money back from the organizer; refunding our fee also needs
  it. For a dispute the platform is debited and can reverse the transfer to recover it.
  [Destination charges](https://docs.stripe.com/connect/destination-charges)
- **1099-K**: Stripe files 1099-K for connected accounts where Stripe controls pricing or the
  connected account pays the fees; where the platform pays, the platform is responsible for the
  applicable 1099s. Thresholds on the page: over $20,000 and over 200 transactions.
  [Tax reporting](https://docs.stripe.com/connect/tax-reporting). Whether ETicketsGo must file
  under each model: **confirm with US CPA / counsel.**
- **Sales tax**: Stripe says liability depends on the business model and regulation, not charge
  type alone. If the platform is liable, direct charges are not supported for Stripe Tax; if the
  connected account is liable, direct charges are used.
  [Tax for Connect](https://docs.stripe.com/tax/connect),
  [Marketplaces](https://docs.stripe.com/tax/tax-for-marketplaces),
  [Platforms](https://docs.stripe.com/tax/tax-for-platforms). Whether state
  marketplace-facilitator laws make ETicketsGo liable for admissions tax when the organizer is
  merchant of record: **confirm with US counsel per state.**

### Razorpay (India)

- **Route cannot do direct collection.** Route splits money that the platform's (primary) account
  received; the buyer pays ETicketsGo. Nothing in the Route documentation lets a linked account
  be the merchant of record. Refunds are issued from the primary account.
  [Route refunds](https://razorpay.com/docs/payments/route/refund.md)
- Direct collection would need the **Razorpay Partners** programme as a technology partner:
  organizers have their own Razorpay accounts, connected by OAuth, and the platform earns a
  commission as a service fee on the sub-merchant's invoice. "Embedded Payments" lets platforms
  control sub-merchant settlements and split funds.
  [Partners](https://razorpay.com/docs/partners.md),
  [Technology partners](https://razorpay.com/docs/partners/technology-partners.md),
  [Embedded Payments](https://razorpay.com/docs/partners/technology-partners/embedded-payments.md),
  [Commissions](https://razorpay.com/docs/partners/commissions.md).
  Whether sub-merchants take payments in their own name, how the commission is invoiced, and who
  handles chargebacks: **confirm with Razorpay.**

### Effects

- **Our fees**: Stripe `application_fee_amount`; Razorpay partner commission (invoiced by
  Razorpay, so our revenue arrives on a different cycle and through a different document). Our
  booking-fee and processing-fee logic would have to produce an application fee per charge, and
  the processing fee would be the organizer's provider cost, not ours.
- **Refunds and cancellations**: refunds come out of the organizer's account. With direct charges
  we must decide per policy whether to return our fee (`refund_application_fee`). If the
  organizer's balance is short, Stripe can debit them; a negative balance on a direct-charge
  account can still be a platform risk under some setups: **confirm with provider.** We lose the
  ability to refund buyers of a cancelled event from money we hold.
- **Disputes**: direct charges - the organizer; destination charges - the platform, recovered by
  reversing the transfer.
- **Taxes, India**: our fee is a service to the organizer and attracts GST (18%) as today, but it
  would be invoiced differently (partner commission). As an e-commerce operator ETicketsGo may
  have to collect **TCS under section 52 of the CGST Act** on supplies made through it, and may
  have **income-tax section 194-O** duties; how this applies when the organizer collects
  directly: **confirm with CA.**
- **Taxes, USA**: sales/admissions tax liability and marketplace-facilitator status by state, and
  1099-K responsibility: **confirm with CPA / counsel.**
- **Reconciliation**: our ledgers today assume we hold the gross. With direct collection the gross
  never enters our books; we would reconcile application fees (Stripe) or partner commission
  (Razorpay) against bookings instead. Payout allocation, settlements and finance overview would
  need a second path.
- **Buyer protection**: weakest. We could still refuse new sales and ask the organizer to refund,
  but the money is theirs. Our terms would have to change.

### What our code would have to change

- Checkout: create the charge on (Stripe) or through (Razorpay partner) the organizer's account,
  with an application fee, while booking verification stays exactly where it is today (webhook
  -> verified payment -> booking confirmed). No manual UPI or off-platform payment.
- Pricing: the processing fee becomes the organizer's provider cost; GST on our fee changes
  shape; fee snapshots on bookings record the application fee.
- Refunds, cancellations, disputes, late-capture recovery and reconciliation all need a
  direct-charge path. Webhooks arrive from connected accounts (Stripe `account` field) or the
  partner integration.
- Ledgers: a second finance path for organizations on direct collection.

## 6. What stays true in every model

- Every booking is verified by our own webhook and booking flow before a ticket is issued.
- No manual UPI transfers, no "pay the organizer on the side", nothing that bypasses checkout.
- Existing payment flows, financial records and fee settings are untouched by this change.

## 7. Recommendation

1. Keep model 1 as the default. Nothing changes for anyone unless switched on.
2. Pilot model 2 with one or two eligible organizers per market, after the steps below: release a
   part (not all) of the organizer share before the event, keep a reserve until the event is
   over, and stop advances on any open dispute.
3. Do not build model 3 now. Revisit only if organizers keep asking after model 2 exists, and
   only after Razorpay confirms a Partners / sub-merchant setup and CA and counsel answer the tax
   questions.

## 8. Steps before anything could be switched on

Provider:

- Razorpay: confirm our account keeps Route under the turnover rule; confirm linked-account
  settlement timing and early release with `on_hold_until`; for model 3, a Partners (technology
  partner / Embedded Payments) agreement.
- Stripe: confirm our platform profile allows transfers before the event with
  `source_transaction`, and the negative-balance rules for connected accounts; for model 3, a
  review of the Connect configuration (who pays fees, who files 1099-K).

Owner, CA and counsel:

- Approve the reserve percentage, the per-event cap and who carries an unrecoverable advance.
- CA (India): GST on our fee under each model, TCS (section 52 CGST) and section 194-O timing.
- US CPA / counsel: sales/admissions tax and marketplace-facilitator status per state; 1099-K.
- Update organizer terms and buyer terms (refunds when money has moved).
- Then a separate PR that switches the approved model on, tested end to end on QA with the
  provider's test mode, before any production money flows. That PR needs owner approval.

## 9. What was built now (request and approval, no money)

- Organizer Payouts page: "How you get paid" shows the current model, "Paid after your event
  (standard)". Owners can ask for "Earlier payouts" (model 2) or "Collect payments directly"
  (model 3) with a short reason, and withdraw it.
- Eligibility, shown and checked on the server: organization APPROVED; the provider account for
  its market verified (Razorpay in India, Stripe in the USA); no open dispute; at least N
  completed events (not cancelled, not test events, and with at least one confirmed, paid
  booking), N = `ORGANIZER_PAYMENT_MODEL_MIN_COMPLETED_EVENTS`, default 3.
- One open request per organization (a unique key on the open request).
- Super Admin queue: Admin -> Payouts -> "Payment model requests". Approve or reject with a
  mandatory reason; Super Admin read from the database, fresh MFA, audited
  (`PAYMENT_MODEL_APPROVED` / `PAYMENT_MODEL_REJECTED`, with `switchedOn: false`). The decision,
  and an organizer's withdrawal, commit in the same transaction as their audit row.
- Approval stores the decision only. A test fails if any code outside the module reads the
  `PaymentModelRequest` table, and an integration test shows a quote, booking, payment and payout
  path are identical before and after an approval.
- Feature flag `ORGANIZER_PAYMENT_MODEL_REQUESTS_ENABLED`, default off. Off, organizers see
  nothing and no request or decision can be made.

Known limitations:

- Open disputes are matched by the dispute's organization, or through its payment to the
  booking's organization. A dispute row with neither (only a bare `bookingId`, which has no
  relation to filter on) is not seen by the eligibility check. Every dispute is still shown to
  the Super Admin, who decides each request by hand, so this cannot switch anything on.
- A coupon's event cannot be changed once the code has been used; create a new code instead.
