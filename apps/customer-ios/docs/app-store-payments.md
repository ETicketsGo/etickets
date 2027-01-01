# App Store payment rules for ticket sales

How the native iOS app decides what it may sell, and why. The app sells in India and the USA.
Researched on 2026-12-12 against the App Store Review Guidelines as published on
developer.apple.com (the page shows no "last updated" date). Re-check before each submission.

**This is an engineering reading of Apple's rules, not legal advice.** Two items need an owner or
legal decision: HYBRID events, and whether to use the US storefront's link allowance. Both are
under "Open decisions" below.

## What the guidelines say (quoted)

| Guideline                                          | Text (verbatim)                                                                                                                                                                                                                                                                                                                                                                                                                            | What it means here                                                                                                         |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| **3.1.1** In-App Purchase                          | "If you want to unlock features or functionality within your app, (by way of example: subscriptions, in-game currencies, game levels, access to premium content, or unlocking a full version), you must use in-app purchase."                                                                                                                                                                                                              | Digital content and services used in the app or over the internet go through IAP.                                          |
| **3.1.3** Other Purchase Methods (intro)           | "Apps in this section cannot, within the app, encourage users to use a purchasing method other than in-app purchase, except for apps on the United States storefront and as set forth in 3.1.1(a) and 3.1.3(a)."                                                                                                                                                                                                                           | The US storefront is the exception. India is not.                                                                          |
| **3.1.3(d)** Person-to-Person Services             | "If your app enables the purchase of real-time person-to-person services between two individuals (for example tutoring students, medical consultations, real estate tours, or fitness training), you may use purchase methods other than in-app purchase to collect those payments. **One-to-few and one-to-many real-time services must use in-app purchase.**"                                                                           | A live online event sold to many people is a one-to-many real-time service, so **IAP is required**.                        |
| **3.1.3(e)** Goods and Services Outside of the App | "If your app enables people to purchase physical goods or services that will be consumed outside of the app, you **must** use purchase methods other than in-app purchase to collect those payments, such as Apple Pay or traditional credit card entry."                                                                                                                                                                                  | A ticket to an in-person event is a service used at the venue. Stripe or Razorpay is **required**, and IAP is not allowed. |
| **3.1.3(b)** Multiplatform Services                | "Apps that operate across multiple platforms may allow users to access content, subscriptions, or features they have acquired in your app on other platforms or your web site … provided those items are also available as in-app purchases within the app."                                                                                                                                                                               | This is a risk for showing online-event tickets bought on the web (see "Residual risks").                                  |
| **3.1.1(a)** Link to Other Purchase Methods        | "These entitlements are not required for developers to include buttons, external links, or other calls to action in their United States storefront apps. … In all other storefronts, except for the United States storefront, where this prohibition does not apply, apps and their metadata may not include buttons, external links, or other calls to action that direct customers to purchasing mechanisms other than in-app purchase." | US: a "buy on the website" link is allowed. India: not allowed.                                                            |

Note: the brief for this work cited 3.1.5 for physical goods. In the current guidelines 3.1.5 is
_Cryptocurrencies_, and the physical-goods rule is **3.1.3(e)**.

### Apple's "online group events" policy

In 2020 Apple temporarily stopped enforcing IAP for "paid online group event services
(one-to-few and one-to-many realtime services)". It extended that deferral to June 2021, then
December 31, 2021, then June 30, 2022. Apple's reminder of November 5, 2021 says: "new apps and
updates offering these realtime one-to-few and one-to-many services must use in-app purchase …
or they won't be approved per guideline 3.1.1". No extension after June 30, 2022 was found. The
rule is now part of 3.1.3(d) itself (the sentence in bold above).

- <https://developer.apple.com/news/?id=6qfoid1d>: April 22, 2021, extension to Dec 31, 2021
- <https://developer.apple.com/news/?id=yeyd5xuh>: Nov 5, 2021, reminder that the requirement applies
- <https://developer.apple.com/news/?id=i71db0mv>: Jan 22, 2022, last extension, to June 30, 2022

### The US storefront after _Epic v. Apple_

- **April 2025.** The district court found Apple in contempt of the 2021 anti-steering
  injunction. Apple then changed its guidelines: the "except for the United States storefront"
  wording quoted above in 3.1.1(a) and 3.1.3.
- **December 11, 2025.** The Ninth Circuit largely upheld the contempt order (161 F.4th 1162).
  It allowed Apple to seek some cost-based commission on linked-out purchases, and sent the
  question back to the district court.
- **2026.** Apple petitioned the Supreme Court (No. 25-1311). Reports say the anti-steering
  measures stay in effect while that continues.

**What this means:** a US-storefront app _may_ link to web checkout, including for digital
content. A commission on those linked purchases may come back. The terms are still being
litigated.

- Ninth Circuit opinion: <https://storage.courtlistener.com/recap/gov.uscourts.ca9.1d02a68e-bb7c-4021-af16-ed352facf157/gov.uscourts.ca9.1d02a68e-bb7c-4021-af16-ed352facf157.182.0.pdf>
- Coverage: <https://9to5mac.com/2025/12/11/apple-defeats-ban-on-charging-commission-on-linked-out-purchases-from-ios-apps/>

**India:** no external-purchase entitlement covers India, so the general rule applies. Apps may
not include "buttons, external links, or other calls to action" toward other ways to pay for
digital content.

### Free tickets

IAP is required for _purchases_ that unlock digital content. A free registration involves no
payment, so there is nothing to route through IAP and no purchase to steer. Free tickets (price 0) to online events are therefore allowed in every storefront. They go through the normal
booking flow, which confirms a free booking without a payment step.

Guideline references: 3.1.1, and 3.1.3(f) ("provided there is no purchasing inside the app, or
calls to action for purchase outside of the app").

## Decision table (what the app does)

The app has no in-app purchase. "Sold in app" means the existing Stripe or Razorpay checkout.

| Storefront | Attendance | Paid tickets                                | Free tickets         | Steering link to the web?                         | Rule                                        |
| ---------- | ---------- | ------------------------------------------- | -------------------- | ------------------------------------------------- | ------------------------------------------- |
| India      | IN_PERSON  | ✅ sold in app (Razorpay/Stripe)            | ✅                   | n/a (not needed)                                  | 3.1.3(e): IAP not allowed                   |
| India      | HYBRID     | ✅ sold in app ⚠️ owner/legal decision      | ✅                   | n/a                                               | 3.1.3(e) for the in-person part (see below) |
| India      | ONLINE     | ❌ not sold, no price shown, neutral notice | ✅ free registration | ❌ never                                          | 3.1.3(d) needs IAP; 3.1.1(a) bars links     |
| USA        | IN_PERSON  | ✅ sold in app (Stripe)                     | ✅                   | n/a                                               | 3.1.3(e)                                    |
| USA        | HYBRID     | ✅ sold in app ⚠️ owner/legal decision      | ✅                   | n/a                                               | 3.1.3(e)                                    |
| USA        | ONLINE     | ❌ not sold, neutral notice                 | ✅ free registration | ❌ none today (allowed in the US; owner decision) | 3.1.3(d) needs IAP or (US only) a link-out  |

### What the customer sees

- **Event page for an ONLINE event**
  - Paid tiers show "Not available in the app" in place of a price.
  - A card titled "Not available in the app" says one of two things:
    - "Tickets for this online event aren't available in the app." when nothing can be booked.
    - "Paid tickets for this online event aren't available in the app. Free tickets can be booked here." when a free tier exists.
  - The booking button is disabled ("Not available in the app") unless a free tier exists.
  - The "From …" price leaves out tiers the app can't sell.
  - Event cards hide the price of a paid online event.
- **Ticket selection**
  - Paid online tiers have no price and a stepper capped at 0.
  - `reserve` refuses a selection containing one (this also covers reserved seats) before
    anything is sent.
- **Booking history**
  - A pending booking for an online event (for example, one started on the website) has no
    "Continue checkout" button. It says "Payment for online events isn't available in the app."
  - The same check stops a payment-return link from reopening checkout (`CheckoutRecovery` uses
    `canResume`).
- **Wording.** No message mentions the website, a browser, another price or another way to pay.
  A unit test checks this.

Code: `Core/Booking/InAppPurchasePolicy.swift` (the rules, one place). It is used by
`EventDetailView.buyable`/`unavailableReason`/`unavailableTitle`,
`EventDetailViewModel.lowestPrice`, `TicketSelectionViewModel.reserve`,
`BookingDetailView.canResume`, and `EventCard`. Tests:
`ETicketsGoTests/AppStoreComplianceTests.swift` and the UI test
`ProductStateUITests.testOnlineEventPaidTicketsNotSoldInApp`.

## HYBRID events: reasoning (owner/legal decision)

A HYBRID event has a real venue and can be attended in person. The app keeps selling its paid
tickets, on these grounds:

- The ticket buys admission to a physical venue, which is "consumed outside of the app" (3.1.3(e)).
- One ticket type today covers both ways of attending (the API has no separate online tier).
  Requiring IAP for it would put IAP on an in-person service, which 3.1.3(e) says "must" use
  other methods.
- Apple has not published guidance on hybrid events.

**Risk.** An App Review reviewer could see the online part as a one-to-many digital service.
Mitigations if Apple objects:

- Treat HYBRID as ONLINE: one line in `InAppPurchasePolicy.paidTicketsSellable`.
- Or have the API split hybrid ticket types into in-person and online tiers, and gate only the
  online tier.

**Owner/legal to confirm before submission.**

## Residual risks and open decisions

1. **HYBRID.** Above.
2. **Showing online-event tickets bought on the web** (3.1.3(b), multiplatform services).
   - The app lists such tickets in My Tickets with their QR, and a strict reading says that
     content should also be offered as IAP.
   - The app delivers no online content: there is no join or stream link anywhere (the API has
     no such field). The ticket is a record and a gate code.
   - Low risk, but if a join link is ever added to tickets, revisit this. The link would be the
     digital content.
3. **US link-out.**
   - Allowed in the US storefront today. The app does not use it: it doesn't read the storefront
     (StoreKit `Storefront.current`), and a commission on linked purchases may return.
   - If the owner wants it for the US only, gate a "buy on eticketsgo.com" link on
     `Storefront.current?.countryCode == "USA"` and keep it out of every other storefront.
4. **Offering IAP for online events** is the other compliant route. It would need:
   - App Store Connect products
   - server-side receipt validation
   - Apple's commission (15–30%)
   - reconciliation with organizer payouts

   Large: estimate 3–4 weeks across API and iOS. Not planned.

5. **Production switches.** All production switches are still `NO`. With `ALLOW_BOOKING_WRITES`
   off, a Prod build is browse-only ("Booking isn't available in the app yet"). App Review could
   question that under 2.1/4.2. Submit with booking enabled, or explain it in the review notes.

## Sources

- App Store Review Guidelines: <https://developer.apple.com/app-store/review/guidelines/> (3.1.1, 3.1.1(a), 3.1.3, 3.1.3(b), 3.1.3(d), 3.1.3(e), 3.1.3(f))
- Apple Developer News: <https://developer.apple.com/news/?id=6qfoid1d>, <https://developer.apple.com/news/?id=yeyd5xuh>, <https://developer.apple.com/news/?id=i71db0mv>
- Ninth Circuit, _Epic Games v. Apple_ (Dec 11, 2025): see the CourtListener link above
- 9to5Mac, Dec 11, 2025: <https://9to5mac.com/2025/12/11/apple-defeats-ban-on-charging-commission-on-linked-out-purchases-from-ios-apps/>
- MacRumors, Apr 29, 2026 (stay reversed): <https://www.macrumors.com/2026/04/29/epic-games-wins-reversal-app-store-fee-battle/>
