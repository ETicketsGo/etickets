# Release notes: ETicketsGo for Android 1.0.0 (versionCode 12)

## For Google Play ("What's new", en-US, 177 of 500 characters)

```
<en-US>
Welcome to ETicketsGo for Android. Find events and films near you, choose your tickets or seats, see every fee before you pay, and keep your tickets on your phone, even offline.
</en-US>
```

## Internal summary (not for the store)

Play release candidate. vc11 was the first candidate after vc8; vc12 adds PRs 716 and 717.
Changes in the app since vc8:

- Razorpay Checkout closes before the seat hold lapses, so a late payment cannot start after
  the hold has ended (PR 670).
- Session renewal: a lost renewal reply no longer looks like token theft, and a dropped
  connection no longer signs the user out. One renewal at a time (PRs 673-675).
- An event that has ended says so instead of "not on sale yet" (PR 701).
- Money wording: an unpaid or released hold shows "Total", not "Paid"; a free booking no
  longer says "Paid Rs 0"; releasing a hold no longer promises "You have not been charged";
  the tickets list no longer shows "0 tickets" for a hold; a payment that is still being
  set up has its own title (PR 716).
- Checkout: on Android 15 and 16 the discount code field and "Apply code" stay above the
  keyboard (PR 717).
- Expo SDK 57 patch alignment (expo-doctor) and dependency security patches (PRs 464, 712,
  713).

Server changes since vc8 that this build works with, unchanged (checked 2026-12-05):

- Durable one-order-per-attempt for Razorpay and Stripe; `PAYMENT_SETUP_UNCONFIRMED` (503).
  The app shows the server's message (PRs 711, 715).
- Request size and shape bounds (PR 714). The app's requests are far below them.
- Late-capture recovery (PR 669), abandoned-checkout reconciliation (PRs 700, 704, 706),
  suspended organizers hidden (PRs 702, 707).

No booking or payment status value that the app reads has changed.
