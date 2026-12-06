# Release notes: ETicketsGo for Android 1.0.0 (versionCode 15)

## For Google Play ("What's new", en-US, 177 of 500 characters)

```
<en-US>
Welcome to ETicketsGo for Android. Find events and films near you, choose your tickets or seats, see every fee before you pay, and keep your tickets on your phone, even offline.
</en-US>
```

## Internal summary (not for the store)

Play release candidate. vc11 was the first candidate after vc8; vc12 added PRs 716 and 717;
vc13 added PRs 719, 720 and 723 (app part); vc14 added PR 725; vc15 adds PRs 729 and 730.
The text for Play above is unchanged: vc15 is still the first public release. Changes in the
app since vc8:

- vc15: the first picture on Home shows the whole event poster. It used to be blown up about
  1.6 times to fill a tall box, so a poster's own words were cut off (for example "CROCHET
  WORKSHOP" showed as "CRO WORK"). The picture now keeps its shape across the full width, and
  a poster of a different shape is shown whole on a blurred copy of itself. On a short phone
  (under 700 points) the title still rides over the darkened bottom of the picture, so "Book
  tickets" stays on the first screen (PR 729).
- vc15: the app claims only website links to an event or a film (`/events/<slug>`,
  `/movies/<slug>`). vc14 also claimed `/booking`, which the app cannot show: a guest who
  tapped "View your tickets" in their email would have landed on Home without their tickets
  once App Links are switched on. Booking, checkout and sign-in links now always open in the
  browser (PR 730).
- vc14: a link to an event or film opened from outside the app (browser, email, QR) opens
  its page once, so one Back press leaves it. A later visit to the same page still opens it
  (PR 725).
- vc13: after a Stripe payment the buyer comes back to the app and sees the booking. The
  link only names the booking; the app reads the status from the server (PR 723). Needs the
  production website and an API setting, see `12-PRODUCTION-RUNBOOK.md`; until then buyers
  close the page themselves, as in vc12.
- vc13: a link that needs an account opens its page after sign-in instead of Home (PR 723).
- vc13: with no city chosen and nothing on sale in the visitor's country, Home names the
  country and points to the city button (PR 719). Seat maps for stage events say "Stage",
  not "Screen" (PR 720).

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

- vc13 server side: the Stripe page names the event instead of the booking number (PR 722,
  API only; the booking id stays in Stripe metadata).

No booking or payment status value that the app reads has changed.

vc13 had a known low defect (D11): an event or film link from outside the app could stack its
page twice. Fixed in vc14 by PR 725.

vc14 had two defects found on the owner's phone (Play Internal testing): D12, the Home hero
cropped the poster (fixed in vc15, PR 729), and D13, the App Links claim included `/booking`
(fixed in vc15, PR 730; harmless until `ANDROID_APP_LINKS` is set in production).
