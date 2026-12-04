# ADR-055: Payment status when a checkout is abandoned or a late capture is refunded

- **Status:** Accepted
- **Date:** 2026-12-04
- **Relates to:** ADR-029 (finance reconciliation), `docs/incidents/2026-10-06-payment-capture-without-confirmation.md`, PR #700, PR #704
- **Scope:** `Payment.status` and `Payment.failureCode` for payments whose booking was never confirmed

## Context

A `Payment` row does two jobs today:

1. **It records the payment's lifecycle.** The statuses are REQUIRES_PAYMENT, PROCESSING, AUTHORIZED, SUCCEEDED, FAILED, VOIDED, PARTIALLY_REFUNDED and REFUNDED.
2. **It decides settlement eligibility.**
   - Settlement, payouts, provider funds and the finance overview count a payment as organizer sales when its status is one of `CAPTURED_PAYMENT_STATUSES` (SUCCEEDED, PARTIALLY_REFUNDED, REFUNDED; `payouts/provider-funds.service.ts`).
   - They then subtract refunds using `Refund` rows only.

Two kinds of payment fit neither job well.

- **An abandoned checkout.** The buyer opened the gateway and never paid. Before #700, the expiry sweep released the booking and left the payment PROCESSING for good. Production held seven of these in 2026-12.
- **A late capture that was refunded.** The gateway captured money for a booking that had already expired or been cancelled. The late-capture workflow (`LateCapture`, kind UNPAYABLE_BOOKING) refunds it once, with a key.
  - Nothing was sold, so there is no `Refund` row, which only exists for a sold booking.
  - The capture and refund amounts and references live on the `LateCapture` row and in the audit log.
  - Production held one of these: Rs 519.18.

The obvious status for the second kind is REFUNDED, but it is wrong here:

- Settlement would count the payment's organizer share as sales.
- With no `Refund` row to subtract, the organizer would be **overpaid** by the full amount.
- `PaymentReconciliationService` would also report STATUS_DISAGREES_WITH_REFUNDS, because `refundedMinor` is 0 and no refund rows exist.

## Decision

A payment whose booking was never confirmed, and which ended with no money kept, is closed as **FAILED**. The reason goes in `failureCode`:

| failureCode             | Meaning                                                                                                                                | Written by                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `CHECKOUT_ABANDONED`    | The hold expired, and the provider reported no payment on the order: every attempt failed or was cancelled, or there were none.        | The expiry sweep, only with provider evidence (`expirePendingBooking`)                   |
| `LATE_CAPTURE_REFUNDED` | Money was captured after the booking ended and was refunded in full through the late-capture workflow. `providerStatus` is `refunded`. | `closePaymentAfterLateRefund`, in the same transaction as the late-capture refund record |

The following are kept as they were:

- the amount, `paidAt`, the provider references, the booking, the tickets, any refunds, settlements and payouts;
- `refundedMinor`, which stays 0. The money is accounted for on `LateCapture`, not as a sale refund.

Every write is guarded on the current status and order, and an audit entry is written with it.

**FAILED is only ever written on evidence.** If the provider times out, raises an error, or reports a refunded or unrecognised attempt, the payment is never closed (#704). It stays open, and the daily stuck-payment check lists it for a person.

### Is this a workaround or the intended model?

**It is the intended state for now, chosen deliberately; it is not a temporary patch.**

Every reader of `Payment.status` agrees with it:

- Settlement, payouts and provider funds leave it out of sales.
- Provider reconciliation matches it. Neither our FAILED nor Razorpay's `refunded` holds funds.
- The finance overview leaves it out.

It does compress two facts into one word. "FAILED" reads to a person as "no money moved", while for LATE_CAPTURE_REFUNDED money moved twice and nets to zero. So:

- Any screen showing these payments must show `failureCode` and `providerStatus` beside `status`.
- The capture and refund themselves are read from `LateCapture`.
- Failure-rate analytics count these rows as failed payments. Abandoned checkouts are commercially failed payments; the handful of refunded late captures inflate the figure slightly.

## Future: separate lifecycle from settlement eligibility

Not done now: there is no migration and no redesign in this release. The cleaner model keeps the two jobs apart:

- **Option A: an explicit flag.** Add `settlementEligible` (or `settlementExcludedReason`) to `Payment`.
  - Settlement and payouts filter on it.
  - Status then describes only what the provider did, so a refunded late capture can read REFUNDED.
  - Needs a migration and a backfill. Every reader of `CAPTURED_PAYMENT_STATUSES` changes in one release.
- **Option B: derive eligibility from the booking.** A payment counts as sales only when its booking was CONFIRMED, and refunds come from `Refund` rows.
  - No new column, but every settlement query gains a join.
  - The rule becomes "sold" rather than "captured", which is arguably the true rule.
- **Option C: a new lifecycle value**, such as `REFUNDED_UNSOLD`.
  - Not recommended: it adds an enum value every reader must learn, and it is the same compression in another word.

**Recommendation:** Option B, or A if B's join cost matters. Do it the next time settlement or payout selection changes, behind the existing payout certification tests. Until then, ADR-055 holds.

## Consequences

- **Abandoned checkouts stop accumulating** as PROCESSING rows, and the daily check (`StuckPaymentReconciliationService`, audit action `PAYMENT_STUCK_CHECK_RUN`, alert `PAYMENT_RECONCILIATION`) is quiet when the system is healthy.
- **Historical rows** from before #700 are corrected once, by an owner-approved, audited script. The same rules apply.
- **Cancellations** follow the same rules (`CHECKOUT_CANCELLED`, in its own PR):
  - a cancellation is not a payment failure until the provider confirms nothing was paid;
  - uncertainty leaves the payment open;
  - a capture after cancellation goes through the late-capture refund.
