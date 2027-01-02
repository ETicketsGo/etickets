# App Store submission pack: ETicketsGo 1.0.0 (build 2)

Everything to enter in App Store Connect for the first iOS release, and what must be true
first. **Nothing here is submitted without the owner's approval.** The wording matches the
approved Google Play listing (`apps/customer-mobile/store-listing/play-1.0.0`).

## Blocking before submission (owner)

1. **Production has no events.** Checked again on 2026-12-30, in both markets:
   - `/public/events` with `country` set to India/IN and to United States/US;
   - `/public/discovery` for Hyderabad, Bengaluru, Mumbai, Delhi, Chennai, New York, Dallas,
     San Francisco, Austin and Chicago;
   - `/public/location/cities`, which lists only cities that have events.

   All of them are empty. www.eticketsgo.com says "No events available in the United States
   yet". App Review rejects an app with nothing to book (guideline 2.1). Publish at least
   one real, free event dated 30 or more days ahead, as described in the Play reviewer-access
   guide (`04-REVIEWER-ACCESS.md`, "A legitimate free event for review").

2. **Reviewer account on production**: an ordinary customer account, signed up in the app with
   email and password.
   - The address is `app-review@eticketsgo.com`; the mailbox or alias must exist first.
   - A random 23-character password is already in the build Mac's login Keychain, under
     "ETicketsGo App Review (production)". To read it:
     `security find-generic-password -s "ETicketsGo App Review (production)" -w`.
     It goes nowhere else except App Store Connect > App Review Information.
   - Checked in the API: customer accounts get no MFA prompt, email verification is not
     needed to book, and production's human check is off. So the reviewer can sign in
     without an SMS or an email code.
   - After signing up, book the free event once from the account, so the reviewer sees a
     ticket straight away.
3. **Production switches** (release doc, section 3b): sign-in and booking must be on in the
   build that is submitted. Build 2 as archived on 2026-12-29 still has them all `NO`.
4. **Screenshots**: the files in `screenshots-6.9-draft/` show the app's built-in sample
   content. Retake them on the production build once real events with images are live.

## App information

| Field              | Value                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Name (30)          | ETicketsGo                                                                                                                                 |
| Subtitle (30)      | Events, films and tickets                                                                                                                  |
| Bundle ID          | com.eticketsgo.customer                                                                                                                    |
| SKU                | ETICKETSGO-IOS                                                                                                                             |
| Primary category   | Entertainment                                                                                                                              |
| Secondary category | Lifestyle                                                                                                                                  |
| Content rights     | Does not contain, show or access third-party content it lacks rights to. Event images are uploaded by organizers under the organizer terms |
| Price              | Free                                                                                                                                       |
| Availability       | United States and India (owner decision, 2026-12-30)                                                                                       |
| Release            | Manual: after approval, the owner releases it in App Store Connect                                                                         |
| Copyright          | 2026 DeepTrics LLC                                                                                                                         |
| Support URL        | https://www.eticketsgo.com/help                                                                                                            |
| Marketing URL      | https://www.eticketsgo.com                                                                                                                 |
| Privacy policy URL | https://www.eticketsgo.com/privacy                                                                                                         |

## Promotional text (170)

```
Find events and films near you, choose your tickets or seats, see every fee before you pay, and keep your tickets on your phone, even offline.
```

## Keywords (100, comma-separated, no spaces after commas)

```
events,tickets,concerts,comedy,movies,cinema,festival,workshop,seats,booking,live music,shows,QR
```

## Description (4,000)

```
ETicketsGo is the easy way to find events and films near you, book tickets, and keep them on your phone.

Find what is on
Choose your country and city and browse concerts, comedy, workshops, food festivals, sports, community events and films. Search by event, venue or artist, or filter by category.

Every fee before you pay
Checkout lists the ticket price and every fee on its own line. The total you see before you pay is the total you are charged.

Choose your tickets
Pick the date, the ticket type and how many you need. For seated shows, choose your exact seats on the seat map. Add parking, bundles and other extras the organizer offers.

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

## What's new in this version

```
Welcome to ETicketsGo for iPhone. Find events and films near you, choose your tickets or seats, see every fee before you pay, and keep your tickets on your phone, even offline.
```

## Screenshots

- Required set: **6.9" iPhone, 1320 × 2868** (App Store Connect scales it for the smaller
  iPhones). Drafts are in `screenshots-6.9-draft/`, in upload order:
  1. Home
  2. Event page
  3. Choose tickets with the price breakdown
  4. Cinema seat map
  5. Ticket with entry QR code
  6. Explore
- They come from `ETicketsGoUITests/StoreScreenshotsUITests` on an iPhone Pro Max simulator,
  with the status bar set to 9:41. The test hides the MOCK badge with a debug-only launch
  argument. To retake on production, run the Prod build and capture the same six screens.
- The content is sample data, and the drafts predate the country switch (the Home city button
  now shows the city or country, e.g. "India"). Retake once production has real events
  (blocking item 4). Best for review: publish the free event in the United States, where App
  Review usually runs, so it is on Home without switching country.

## App Privacy (Data collection answers)

These answers cover the app's own manifest (`ETicketsGo/Resources/PrivacyInfo.xcprivacy`) plus
the Razorpay SDK's manifest, which ships inside the app. Answer **No** to tracking for
everything: neither the app nor the SDK tracks users across other companies' apps or websites.

| Data type                          | Linked to the user | Purposes                                                                                                                                                   |
| ---------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contact info: Name                 | Yes                | App Functionality; Analytics and Product Personalization (Razorpay)                                                                                        |
| Contact info: Email address        | Yes                | App Functionality; Analytics and Product Personalization (Razorpay)                                                                                        |
| Contact info: Phone number         | Yes                | App Functionality; Analytics and Product Personalization (Razorpay)                                                                                        |
| Contact info: Physical address     | Yes                | App Functionality; Analytics (Razorpay, at payment)                                                                                                        |
| Financial info: Payment info       | Yes                | App Functionality; Analytics and Product Personalization (Razorpay). Card details are entered on the payment partner's screens, never stored by ETicketsGo |
| Purchases: Purchase history        | Yes                | App Functionality                                                                                                                                          |
| Identifiers: User ID               | Yes                | App Functionality                                                                                                                                          |
| Identifiers: Device ID             | Yes                | App Functionality; Analytics and Product Personalization (Razorpay)                                                                                        |
| Usage data: Product interaction    | Yes                | App Functionality; Analytics and Product Personalization (Razorpay)                                                                                        |
| User content: Customer support     | Yes                | App Functionality                                                                                                                                          |
| Diagnostics: Crash data            | Yes                | Analytics (Razorpay)                                                                                                                                       |
| Diagnostics: Other diagnostic data | No                 | Analytics (Razorpay)                                                                                                                                       |

The app has no advertising, no third-party analytics SDK and no tracking domains. Push
notifications are off in this build.

## Age rating (questionnaire answers)

These answers reflect what the platform actually sells and shows:

- **Films:** posters, synopsis and the certificate pill. India's "A" (adults only) and US
  R-rated films can be listed. There are no trailers.
- **Events:** organizers choose music, comedy, sports, workshops, conferences, food and
  drink, or "Other" with a free-text type. Every listing is moderated before it is published
  (`apps/api/src/events/moderation`). An event's age limit is shown on its page ("event.ageLimit").
- **No user-generated content:** the app has no reviews, comments or chat.

| Question                                         | Answer          | Why                                                                              |
| ------------------------------------------------ | --------------- | -------------------------------------------------------------------------------- |
| Parental controls                                | No              |                                                                                  |
| Age assurance                                    | No              | Age limits are shown and enforced at the door, not in the app                    |
| Unrestricted web access                          | No              | Organizer and help links open in Safari. Payment uses the provider's own screens |
| User-generated content                           | No              | Listings come from vetted, moderated organizers                                  |
| Messaging and chat                               | No              |                                                                                  |
| Advertising                                      | No              |                                                                                  |
| Profanity or crude humor                         | Infrequent/Mild | Comedy event titles and descriptions, film titles                                |
| Horror/fear themes                               | Infrequent/Mild | Horror film posters and synopses                                                 |
| Alcohol, tobacco or drug use or references       | Infrequent/Mild | Food-and-drink events, bars, beer festivals                                      |
| Mature or suggestive themes                      | Infrequent/Mild | Adult-certificate film synopses                                                  |
| Sexual content or nudity                         | None            | Moderation keeps it out of listings and posters                                  |
| Graphic sexual content and nudity                | None            |                                                                                  |
| Cartoon or fantasy violence                      | Infrequent/Mild | Animated and action film posters                                                 |
| Realistic violence                               | Infrequent/Mild | Action and thriller film posters                                                 |
| Prolonged graphic or sadistic realistic violence | None            |                                                                                  |
| Guns or other weapons                            | Infrequent/Mild | Action film posters                                                              |
| Medical or treatment information                 | None            |                                                                                  |
| Simulated gambling                               | None            |                                                                                  |
| Contests                                         | None            |                                                                                  |
| Gambling (real money)                            | No              |                                                                                  |
| Loot boxes                                       | No              |                                                                                  |

App Store Connect works out the rating; with these answers expect **13+**. Answering
"None" everywhere would claim 4+, which film listings cannot honestly support. "Frequent/
Intense" is not justified either: posters and text are the only media, and listings are
moderated.

## Export compliance

The app uses only standard HTTPS, which is exempt. `ITSAppUsesNonExemptEncryption = NO` is in
the build, so App Store Connect asks no question.

## Before any payment test on QA (build 1)

- **Server side:** the QA API refuses live Stripe or Razorpay keys unless
  `PAYMENT_ALLOW_LIVE_KEYS_LOWER_ENV=true` (`apps/api/src/config/configuration.ts`). The
  backend session confirms that flag is unset on QA.
- **On the phone, before paying:** Razorpay's sheet must show a **Test Mode** label and
  Stripe's page a **Test mode / Sandbox** badge. If either is missing, stop and do not pay.
- **Test cards:** Stripe `4242 4242 4242 4242`, any future date, any CVC. For Razorpay use
  the test card from Razorpay's dashboard, or UPI `success@razorpay`.

## App Review Information

- **Sign-in required:** Yes (for booking and tickets). Browsing works without an account.
- **User name / password:** the reviewer account from blocking item 2. Enter it in App Store
  Connect only.
- **Contact:** the owner's name, phone and email.

### Notes for the reviewer (paste, after filling in the event name)

```
ETicketsGo sells tickets to real-world events and cinema shows that take place outside the app (guideline 3.1.3(e) / 3.1.5(a)). Payments are made through Stripe (United States) or Razorpay (India) on the payment partner's secure screens. No digital content or in-app features are sold.

How to review:
1. Browse without signing in: Home, Explore, any event page and its ticket prices.
2. Sign in with the account provided (Account > Sign in or create account > Email).
3. The app opens in the market of the device's region. If "<FREE EVENT NAME>" isn't on Home, tap the city button at the top right, choose <COUNTRY OF THE EVENT> and "All cities in <COUNTRY>". Open the event (or search for it in Explore), tap Book tickets, choose 1 ticket and tap Reserve. The free booking confirms at once.
4. Your ticket and its entry QR code are under Tickets. They open offline too.
5. You can cancel the free booking from Account > Booking history.
6. Account deletion: Account > Delete account.

Paid online events (live streams, online classes) are not sold in the app. The app shows them without a price, under guideline 3.1.3(d). Please do not complete a paid purchase. If you open a paid event, you can go as far as the payment screen and close it. Your held tickets are released automatically.
```

## Build to submit

- **1.0.0 (2)**, the Prod configuration, after the owner approves the switches in the release doc
  (section 3b).
- Build 1 is the internal TestFlight build for QA certification. It was uploaded "internal
  testing only", so App Store Connect will not let it be submitted for review or given to
  external testers.
