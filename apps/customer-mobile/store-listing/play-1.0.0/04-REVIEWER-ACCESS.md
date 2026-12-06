# Reviewer access (App content > App access)

## The rule we follow

Google requires credentials that are **always available, reusable, valid from any location
and written in English**. For one-time-code sign-in it asks for a way around the code. We
meet that with **email and password sign-in**, which the app already has. There is no
bypass, no hard-coded account, no test OTP and no change to production authentication.

## What the owner must prepare on PRODUCTION (blocking for review)

1. **At least one real, published, free event** on production, dated at least 30 days ahead.
   On 2026-12-05 production lists **one** public event: a real organizer's paid workshop in
   Hyderabad ("Crochet Social", 20 December, from Rs 249). There is **no free event**, and
   nothing in the United States. Without a free event a reviewer cannot reach tickets or the
   QR code without paying, and the app risks rejection for "functionality not available". Do
   not point reviewers at a real organizer's paid event.
2. **A dedicated reviewer customer account** (procedure below).
3. Optional: a real paid event, so the reviewer can see the paid checkout up to the payment
   screen. They are told not to pay.

## A legitimate free event for review

There is no hidden or unlisted event type, so whatever the reviewer books is also on sale to
the public. It must therefore be a real event that really takes place, described honestly.
Do not publish a fake listing, a "test" event or an event you do not intend to hold.

Recommended: **a free online session the ETicketsGo team actually runs**, for example
"ETicketsGo live walkthrough: buying and using tickets (online, free)", a 30-minute video
call held once a month.

| Setting     | Value                                                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Organizer   | The company's own approved organizer account on production (not a customer's organizer)                                                |
| Attendance  | **Online**. Online events show in every city of their country, so a US reviewer sees a US online event on Home without choosing a city |
| Country     | United States (Google's reviewers are mostly there). Add an India session too if you want Indian reviewers covered the same way        |
| Price       | Free (declared free, so no payment provider is involved)                                                                               |
| Dates       | One session at least 30 days ahead, plus the next ones, so the listing never runs out during a review                                  |
| Capacity    | Enough that reviewers and real attendees never sell it out (for example 200)                                                           |
| Description | What happens, who hosts it, and how the joining link is sent. True in every word                                                       |

If a session must be cancelled, cancel it through the organizer console so ticket holders are
told, as with any event.

Alternative: a real organizer's genuinely free event, with that organizer's written consent
to reviewers booking and cancelling tickets.

Engineering does not create production events or accounts without the owner's approval.

## Reviewer account procedure (no bypass)

1. Create a role mailbox the company controls, for example `play-review@eticketsgo.com`,
   readable by the owner (password reset and booking emails go there).
2. Sign up through the normal path on production (website or app, "Create an account" >
   Email). It is an ordinary CUSTOMER account: never an organizer, admin or staff account, and
   no special flag.
3. Password: 20 or more random characters from the password manager. Paste it only into Play
   Console > App access. Never into email, chat, tickets or this repository.
4. Sign in once on the website and once in the app to confirm it works. Email sign-in needs no
   SMS, so it works from any country.
5. Keep it valid while any review is open: do not change the password and do not delete it. If
   a reviewer deletes it (they may test deletion), sign up again with the same email and
   update Play Console.
6. After the review, change the password if it was ever shared outside Play Console. Check the
   account's bookings now and then; cancel any free tickets left behind.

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
1. Find the free event "<FREE_EVENT_TITLE>" on Home. If it is not there, tap the city button at the top of Home and choose "<CITY>".
2. Open it, tap "Choose tickets", add one ticket, tap "Continue", then "Get my tickets".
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
