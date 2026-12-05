# Google Play store listing: ETicketsGo 1.0.0

Copy-ready text for Play Console > Grow users > Store presence > Main store listing.
Default language: English (United States). Everything below describes features in build
1.0.0 (versionCode 11) as tested on 2026-12-05.

## App details

| Field                           | Value                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| App name                        | `ETicketsGo`                                                                          |
| Developer (account)             | DeepTrics LLC (Google Play organization account, USA)                                 |
| App or game                     | App                                                                                   |
| Free or paid                    | Free (tickets are paid for real-world events; see below)                              |
| Category                        | Events                                                                                |
| Tags (pick in Console, up to 5) | Events; Tickets; Entertainment; Local; Concerts (choose the closest ones Play offers) |
| Email (public)                  | support@eticketsgo.com                                                                |
| Website                         | https://www.eticketsgo.com                                                            |
| Phone (public)                  | Optional. Leave empty unless a staffed support number exists.                         |
| Privacy policy                  | https://www.eticketsgo.com/privacy                                                    |

## Short description (80 characters max)

```
Find events and films near you. See every fee before you pay. Tickets offline.
```

## Full description (4,000 characters max)

```
ETicketsGo is the easy way to find events and films near you, book tickets, and keep them on your phone.

Find what is on
Choose your city and browse concerts, comedy, workshops, food festivals, sports, community events and films. Search by event, venue or artist, or filter by category.

Every fee before you pay
Checkout lists the ticket price and every fee on its own line. The total you see before you pay is the total you are charged.

Choose your tickets
Pick the date, the ticket type and how many you need. For seated shows, choose your exact seats on the seat map.

Pay securely
Payment happens on our payment partner's secure screens. ETicketsGo never sees or stores your card number.

Your tickets, even offline
Your tickets are saved on your phone, so the entry QR code opens at the door even when the venue has no signal.

Times you can trust
Every time is shown in the venue's own time zone, so your ticket matches the door.

Clear cancellation and refund rules
Each event shows its refund rule before you buy. Free tickets can be cancelled from your booking, and you can ask for a refund on paid bookings where the event allows it.

Your account, your choice
Sign in to see your tickets on your phone and on the web. You can delete your account at any time from Account > Delete account.

ETicketsGo is operated in the United States by DeepTrics LLC and in India by DeepTrics Software Solutions Private Limited.
```

## Release notes (500 characters max)

```
<en-US>
Welcome to ETicketsGo for Android. Find events and films near you, choose your tickets or seats, see every fee before you pay, and keep your tickets on your phone, even offline.
</en-US>
```

## Graphics (files in `../store-assets/`)

| Asset              | File                                 | Spec checked 2026-12-05                                                                                                    |
| ------------------ | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| App icon           | `app-icon-512.png`                   | 512 x 512, 32-bit PNG (RGBA, opaque), 6 KB                                                                                 |
| Feature graphic    | `feature-graphic-1024x500.png`       | 1024 x 500, 24-bit PNG, no alpha, 31 KB                                                                                    |
| Phone screenshots  | `phone-screenshots/01..08-*.png` (8) | 1080 x 2400, 24-bit PNG, no alpha, 0.2-1.1 MB, ratio 2.22 (Play maximum 2.3), short side >= 1080 so eligible for promotion |
| Tablet screenshots | none                                 | Not provided: the app is phone-first and was not certified on tablets. Leave the tablet sections empty.                    |

Screenshot order and captions (captions are optional, for your reference):

1. `01-discover-events.png`: events in your city
2. `02-explore-and-search.png`: explore and search
3. `03-event-details.png`: event details, time zone note, price from
4. `04-choose-tickets.png`: dates, ticket types and quantities
5. `05-checkout-price-breakdown.png`: every fee on its own line
6. `06-booking-confirmed.png`: confirmed booking with the entry QR code
7. `07-my-tickets.png`: your tickets, saved on the phone
8. `08-ticket-qr-offline.png`: the ticket opening in airplane mode

### What the screenshots show (honesty notes)

- Real screens of the ETicketsGo Android app (QA build from the same app source as
  versionCode 11) on an Android 14 phone emulator, 1080 x 2400, in Android's demo mode
  (clean status bar). Nothing was edited or composited.
- Content is from the QA environment's demonstration catalogue. Every event carries a
  visible **"Sample event"** label and is fictional. Production has no public events yet,
  so production screenshots are not possible today.
- Synthetic account "Demo Customer" (`@eticketsgo.test`, a reserved test domain), deleted
  after capture. No real customer's name, email, phone or payment details appear.
- The QR codes belong to QA test tickets for a fictional free event; both bookings were
  cancelled after capture, so the codes admit no one, and QA tickets are never valid in
  production.
- The event photos are the QA demo catalogue's images. One home-screen card at the bottom of
  `01` shows runners (small, cropped). Confirm the image licence allows use in store
  marketing, or ask for that screenshot to be retaken.
- Retake the set with real production events once they exist (recommended before or soon
  after the production launch).

## Price and payments statement (for your reference, not a listing field)

The app is free. Customers pay organizers for tickets to real-world events (live events and
cinema). Under Google Play's Payments policy, Google Play's billing system must not be used for
physical services such as tickets for live events, so payments go through Razorpay (India) and
Stripe (United States). No digital goods are sold, and there are no in-app products or
subscriptions to declare.
