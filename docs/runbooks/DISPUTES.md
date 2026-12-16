# Card disputes and chargebacks - runbook

A dispute (also called a chargeback) is when a buyer asks their bank or card company to reverse a
payment instead of asking us for a refund. The bank pulls the money back and gives us a few days
to send proof that the sale was genuine.

This is a one-person process. No second approval is needed.

## What the platform already does (no action needed)

- Stripe (`charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`) and
  Razorpay (`payment.dispute.created`, `payment.dispute.won`, `payment.dispute.lost`) webhooks
  create and update a `Dispute` row
  (`apps/api/src/payments/dispute/dispute.service.ts`,
  `apps/api/src/payments/webhooks/stripe/stripe-webhook.processor.ts`,
  `apps/api/src/payments/razorpay/razorpay-webhook.processor.ts`).
- The admin inbox gets a CRITICAL "Payment dispute opened" notice. It never contains the
  cardholder's name, email, phone or card details.
- While a dispute is open, that event's unsettled money is held from the organizer's payout.
- If the dispute is lost, the amount is recorded and taken from the organizer's balance once
  (repeat webhooks do not deduct twice). If it is won, the hold is released.
- Admin > Disputes (`apps/admin-web/app/admin/disputes`) lists every dispute with its amount,
  status and the date the answer is due.

## What you do when a dispute opens

1. **Open Admin > Disputes.** Note the booking, event, amount and the due date.
2. **Look up the booking** in Admin (search the booking reference). Check:
   - Was the ticket scanned at the door (check-in time)? This is the strongest proof.
   - Did the confirmation email go out (Notifications on the booking)?
   - Was the event held, or cancelled/rescheduled? If cancelled, was a refund issued?
   - Did the buyer contact support first (ETG-SUP reference)?
3. **Decide:**
   - If the buyer is right (event cancelled and not refunded, double charge, no ticket
     delivered): accept the dispute in the provider dashboard. Do not also refund - the bank
     has already returned the money.
   - Otherwise: answer with evidence (step 4).
4. **Send evidence in the provider's own dashboard, before the due date:**
   - Stripe: https://dashboard.stripe.com/disputes - open the dispute, "Counter dispute".
   - Razorpay: https://dashboard.razorpay.com/app/disputes - open the dispute, "Submit evidence".
   - Attach: the booking confirmation (PDF or screenshot of the email), the check-in record
     (time and gate), the event page showing date/venue and the refund policy the buyer saw at
     checkout, and any support conversation.
   - Write two or three plain sentences: what was bought, when, and that it was delivered/used.
5. **Tell the organizer** only if you need their evidence (for example a door list). Never send
   them the cardholder's card details.
6. **Wait for the result.** The webhook updates the row to WON or LOST by itself. Nothing to do
   in the admin when it closes.

## Once, at setup (owner)

- Stripe Dashboard > Developers > Webhooks > the production endpoint: make sure
  `charge.dispute.created`, `charge.dispute.updated` and `charge.dispute.closed` are ticked.
- Razorpay Dashboard > Accounts & Settings > Webhooks > the production webhook: make sure
  `payment.dispute.created`, `payment.dispute.won` and `payment.dispute.lost` are ticked.
- Turn on the providers' own dispute emails to your address as a backup.

## Preventing disputes

- A clear event name on the card statement (Stripe: statement descriptor; Razorpay: brand name).
- Answer support requests within a day; most disputes start as unanswered questions.
- Refund promptly when an event is cancelled (the platform does this automatically).
