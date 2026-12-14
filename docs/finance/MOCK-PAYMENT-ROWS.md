# Payment rows with provider "mock" in production

Checked 2026-12-14 against PROD with read-only SQL (`BEGIN TRANSACTION READ ONLY ... ROLLBACK`).
Nothing was changed or deleted.

## What was found

13 `Payment` rows have `provider = 'mock'`. All 13 are `FAILED`, none has a provider reference,
and none has a ticket, a refund or a second payment row.

| Event                                          | Event state | Rows | Booking states         |
| ---------------------------------------------- | ----------- | ---- | ---------------------- |
| Hyderabad Live: Comedy Night (test)            | archived    | 2    | 2 expired              |
| Hyderabad Live: Music Festival (test)          | archived    | 4    | 3 expired, 1 cancelled |
| Power Bi Workshop (test)                       | archived    | 1    | 1 cancelled            |
| Stitch and Spills                              | completed   | 3    | 2 expired, 1 cancelled |
| Joy of Loops - Crochet Workshop                | completed   | 1    | 1 expired              |
| Open Mic - An Evening of Chaos & Conversations | published   | 2    | 2 expired              |

They were created between 2026-09-28 and 2026-12-09. Their face amounts add up to 691,457 minor
units (INR and USD mixed). No money was taken for any of them.

## Why they exist

`BookingsService` creates every paid online booking with a placeholder payment row:
`provider: 'mock'`, `status: REQUIRES_PAYMENT`, the booking total and currency
(`apps/api/src/bookings/bookings.service.ts`, the `payment.create` in booking creation).
When the buyer starts paying, the row is taken over by the real provider (Razorpay or Stripe)
and gets its provider reference.

If the buyer never starts paying, the hold expires or the buyer cancels, and the placeholder
is closed as `FAILED` still carrying the name "mock". These 13 rows are exactly that: checkouts
that were opened and abandoned before any payment page was shown.

This is not the simulated payment gateway. Production refuses to start with
`PAYMENT_PROVIDER_NAME=mock` (`apps/api/src/config/configuration.ts`).

## Effect on money

- Settlement, payouts and reconciliation read successful payments only, so these rows add nothing.
- A plain `SUM("amountMinor")` over all `Payment` rows (as used by the backup drill fingerprint)
  includes them. That figure is a row fingerprint, not revenue.

## Decision

Keep the rows. They are the record of abandoned checkouts and belong to real bookings. Do not
delete them.

Possible later improvement (not done): name the placeholder provider `pending` or `none`
instead of `mock`, so admin payment lists do not suggest a test gateway was used. That needs a
code change and a decision on the historical rows (leave them as they are).
