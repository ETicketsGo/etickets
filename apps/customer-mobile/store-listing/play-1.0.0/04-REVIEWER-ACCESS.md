# Reviewer access (App content > App access)

## The rule we follow

Google requires credentials that are **always available, reusable, valid from any location
and written in English**. For one-time-code sign-in it asks for a way around the code. We
meet that with **email and password sign-in**, which the app already has. There is no
bypass, no hard-coded account, no test OTP and no change to production authentication.

## What the owner must prepare on PRODUCTION (blocking for review)

1. **At least one real, published, free event** on production, in India or the United
   States, dated at least 30 days ahead. On 2026-12-05 production lists **one** public
   event: a real organizer's paid workshop in Hyderabad ("Crochet Social", 20 December, from
   Rs 249). There is **no free event**, and nothing in the United States. A reviewer
   therefore cannot reach tickets or the QR code without paying, and the app risks
   rejection for "functionality not available". A free event lets a reviewer book without
   any payment. Do not point reviewers at a real organizer's paid event.
   - **Where the reviewer is matters.** With no city chosen, Home shows the reviewer's own
     country. A reviewer in the United States sees an empty Home while every event is in
     India. In build 12 that empty Home says "No events are on sale yet. Check back
     soon." PR 719 changes it to "Nothing on sale in the US yet. Try another city from
     the button at the top." (needs build 13). Either way, the instructions below tell the
     reviewer to choose the city first, so put the free event in a city you name there.
2. **A dedicated reviewer customer account** made through the normal sign-up (website or app,
   "Create an account" > Email):
   - email: a role mailbox the owner controls, for example `play-review@eticketsgo.com`;
   - a long random password, kept in the password manager and pasted only into Play Console;
   - an ordinary CUSTOMER account. Never an organizer or admin account, never MFA-exempt
     staff access.
   - Do not let the password expire and do not delete the account while a review is open.
     If the account is deleted by a reviewer testing deletion, recreate it with the same
     email and update Play Console.
3. Optional: a real paid event, so the reviewer can see the paid checkout up to the payment
   screen. They are told not to pay.

## Text to paste into Play Console

Fill in the three placeholders. Do not put the password anywhere else.

```
ETicketsGo sells tickets for real-world events. Browsing events, films and seat maps needs no account.

Sign-in is needed for checkout, Tickets and Account. Please use EMAIL sign-in (phone sign-in sends a one-time SMS code and cannot be used by reviewers):
1. Open the Account tab and tap "Sign in".
2. Choose the "Email" tab.
3. Email: <REVIEWER_EMAIL>
   Password: <REVIEWER_PASSWORD>

To book without paying:
1. Choose the city "<CITY>" (button at the top of Home).
2. Open the free event "<FREE_EVENT_TITLE>", tap "Choose tickets", add one ticket, tap "Continue", then "Get my tickets".
3. The booking opens with the entry QR code. It is also under the Tickets tab and opens without a network connection.
4. To cancel: open the booking, scroll down, tap "Cancel tickets".

Paid events open the payment provider's own secure screen (Razorpay in India, Stripe in the United States). Please do not complete a payment: it would charge a real card.

Account deletion: Account > Delete account, then type DELETE. This permanently deletes the reviewer account (we will recreate it). The same is available without the app at https://www.eticketsgo.com/delete-account

Support: support@eticketsgo.com
```

## Why not a QA or test environment

The Play build talks only to the production API (`https://api.eticketsgo.com/api`, checked
in the bundle). QA accounts and QA events do not exist in production, and shipping a switch
to another environment would be a debug feature in a release build.

## Internal testing (no Google review)

Internal testers sign in with their own accounts. They can use email or phone sign-in where
production SMS is available for their number's country.
