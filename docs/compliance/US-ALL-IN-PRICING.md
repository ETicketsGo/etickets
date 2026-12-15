# US all-in ticket pricing (issue #785)

Status: phase 1 merged in PR #790; phase 2 (no "+ fees" fallback, native apps) on branch
`feat/us-all-in-pricing-phase2` (display only). Research and sources checked 2026-12-14.
This note is research for counsel, not legal advice. Items marked UNVERIFIED could not be confirmed against a
primary source (several state sites refused the research tool).

## What the platform does now

**The rule.** This applies to a US event: the venue is in the US, or the tickets are priced in USD. Before
checkout, every ticket price the buyer sees is the total for ONE ticket. That total is the face price plus
the booking fee plus the payment processing fee. Every online buyer pays both fees, whatever the payment
method.

- The total is the largest price shown. The face price and the fees follow in smaller type.
- Sales tax added on top is left out of that total. It is listed separately in the checkout breakdown before
  payment (16 CFR 464.2(c)).
- If no reliable all-in figure can be worked out, NO number is shown: a card says "See prices", a ticket row,
  seat category or add-on says "Price shown at checkout", and a total before the quote is "-". "$X + fees" is
  not used anywhere (owner decision, phase 2). The event stays bookable: the live quote shows the real total,
  with every fee, as soon as a ticket is chosen, before any personal information is asked for.
- Add-ons and bundles have no all-in price. On a US event they show no number; once added, the quote below
  prices them with every fee.

**Display only.** No amount charged, fee rate, rounding rule or PROD fee setting changed. Tests prove:

- quotes are identical under every display setting;
- the totals pinned from before this change still hold (USD $27.03 / $54.06 / $135.15, INR Rs 519.18).

**How the all-in figure relates to the charge.** These are the exact conditions; each is pinned by
`apps/api/src/pricing/us-all-in-price-display.spec.ts`.

- **One ticket.** The all-in figure IS the checkout quote for one ticket at that event, less only the tax
  added on top (`AdvertisedPriceService.allInForTicket` runs `PricingService.quote`). It uses the same
  inputs as the checkout:
  - the place of sale as the checkout derives it (`saleTaxPlace`): the venue's country and region, or the
    organizer's registered address where the venue has none on file (tested with a venue that has no
    region and a dearer California band);
  - the fee bands for that place;
  - the per-market processing rate, FLAT or COST_RECOVERY. A COST_RECOVERY gross-up includes the added
    tax, as checkout's does; this is tested with an 8.63% sales tax;
  - the ticket's own tax category (`ticketTaxCategory`, as checkout passes it) and the organizer's
    registered region, so a per-category tax rule rates the card exactly as it rates the order (tested
    with two categories at different rates);
  - the event's fee policy.

  So the card equals the checkout's pre-tax amount for one ticket, with the configuration as it stood when
  the card was produced (see the cache window below).

- **Two or more tickets.** The checkout prices the whole order. Any part charged once per ORDER is shared
  between the tickets: the seeded US booking-fee bands are FLAT per order, and so is a fixed 30c or the
  provider's fixed fee under COST_RECOVERY. The order total is therefore at most the per-ticket all-in price
  times the number of tickets.
  - Tested for 2 and 5 tickets with the seeded FLAT bands, FLAT 2% and COST_RECOVERY.
  - With per-ticket bands and a percentage-only processing fee the order is linear: exactly that many
    all-in prices (tested).
  - With per-ticket bands and a per-order fixed part, rounding can put the total up to 1 cent per ticket
    above n x all-in (tested bound). This is not the seeded US schedule; flagged for counsel (question 3).

  For the quantity actually chosen, the event page and seat page show the checkout's own quote, before any
  personal information is asked for.

- **Fee waivers and overrides.** A card uses a waiver only while it is safely alive: more than 1 hour from
  its end and more than 5 orders from its cap. Otherwise the card shows the price without the waiver, which
  is never lower than the charge.
- **Cache window, plainly.** A card's quote inputs (fee bands, tax rules, processing rate, active fee
  policies, whether a cinema pricing policy is active) and each card's result are cached in the API process
  for at most 30 s (`apps/api/src/pricing/advertised-price-cache.ts`), so a page of 24 cards costs about 5
  reads, not 24 quotes, and an event with 30 dates x 4 ticket types is quoted 4 times (tested).
  - Every admin write to fee rules, fee schedules, processing settings, fee policies, tax rules and cinema
    pricing policies clears the cache at once in the process that made the change. Another API replica
    clears its copy within 30 s.
  - A waiver's order count (`usedOrders`) moves with every booking and does not clear the cache; the
    5-order margin above covers that window.
  - Separately, some catalogue responses are cached for anonymous visitors: the cinema catalogue for 60 s
    and the discovery sections for 45 s.
  - So after an administrator raises a fee, a listing can show the old, lower all-in figure for up to about
    a minute. Every quote at checkout is live, and a quote made under an older fee schedule is refused at
    booking and re-quoted (fee-version check), so nobody is charged a total they were not shown.
- **FAIL CLOSED: NO NUMBER (phase 2).** If a card's all-in figure cannot be worked out honestly, that card
  shows no price at all (API: `fromPriceMinor: null` with `fromPriceWithheld: true`; on the event page no
  `allInPriceMinor`; on the seat layout no entry in `allInPriceMinorByPrice`). The storefront says "See
  prices" or "Price shown at checkout". The API logs a warning naming the event. It never shows a lower
  figure, never shows the face price, and never fails the whole page. This happens when:
  - the quote fails for any reason (a database error, a tax rule that cannot rate the ticket);
  - the platform uses an external tax provider (`TAX_PROVIDER=external`): listings never call it;
  - an ACTIVE cinema pricing policy covers the market (matched as the checkout matches it, and across the
    market's spellings such as "US" and "United States"). The checkout may add a maintenance charge or cap
    the fee there, and the card does not model that.

  Each card is priced on its own, so one failure affects only that card (tested). Structured data then
  carries no offer for that date, and a cart total before the quote shows "-".

**How the mode is chosen** (`apps/api/src/pricing/price-display.ts`, `PriceDisplayPolicy`):

1. `PRICE_DISPLAY_MODE_BY_MARKET`, an explicit setting such as `USD=all_in,INR=itemised`. Keys are an ISO
   country or currency code, and a country key wins over a currency key.
2. The built-in market default: `US` and `USD` are `all_in`.
3. `PRICE_DISPLAY_MODE`, the old global setting, for every other market (PROD: `itemised`).

India therefore stays `itemised`, exactly as before. Its API output carries `allInPriceMinor: null` and
reads nothing extra. Its storefront markup is byte-identical (component snapshot test).

**Surfaces (phase 2 review of every customer-facing price, 2026-12-14)**

"Before" is main after PR #790. "After" is this branch. US = an event in an all-in market (venue in the US or
priced in USD). India and every itemised market: unchanged on every row (tests named below).

| Surface                                                                                            | File                                                                                                                                                                  | Before (US)                                                | After (US)                                                                                                                |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Home, Explore, search results, organizer page, "Recently viewed" / wishlist cards                  | `apps/customer-web/components/home/parts.tsx` (`FromPrice`), cards from `public-events.service.ts`                                                                    | "From $24.75 incl. fees"; fail closed "From $24.00 + fees" | "From $24.75 incl. fees"; fail closed "See prices" (no number)                                                            |
| Recommendations ("You might also like")                                                            | `apps/api/src/recommendations/strategies/recommendation-cards.ts` -> `FromPrice`                                                                                      | as cards                                                   | as cards                                                                                                                  |
| Saved card snapshot (recently viewed, wishlist)                                                    | `event-page.tsx`, `account/tickets/[ticketId]/page.tsx` via `cardPriceFromTicket`                                                                                     | face price + "+ fees" when no all-in                       | all-in, or withheld (no number); an older saved US card with a face price now shows "See prices"                          |
| Movie / showtime pills                                                                             | `apps/customer-web/components/showtimes/showtime-pill.tsx`, `movies.service.ts`                                                                                       | "$20.00 + fees" fail closed                                | "see prices" (no number)                                                                                                  |
| Event page: hero "From" and sticky bar                                                             | `apps/customer-web/app/[locale]/events/[slug]/event-page.tsx`                                                                                                         | "From $24.00 + fees" fail closed                           | no "From" figure when the cheapest ticket has no all-in price                                                             |
| Event page: ticket categories, seated price list                                                   | same                                                                                                                                                                  | "$24.00 + fees" fail closed                                | "Price shown at checkout"                                                                                                 |
| Event page: add-ons and bundles                                                                    | same                                                                                                                                                                  | "$12.00 + fees"                                            | "Price shown at checkout"; the quote prices them with fees once added                                                     |
| Promotions: bundle "Save $X" pill                                                                  | same                                                                                                                                                                  | shown (a saving on prices before fees)                     | hidden on US events (no all-in figure to save against); India unchanged                                                   |
| Promotions: coupon / discount                                                                      | `apps/customer-web/components/price-breakdown.tsx`                                                                                                                    | a line in the quoted breakdown                             | unchanged (under the quoted total)                                                                                        |
| Seat selection: seat map blocks, category legend, venue overview                                   | `show-page.tsx`, `components/seat-selection/seat-map.tsx`, `venue-map.tsx`                                                                                            | "$20.00 + fees" fail closed                                | "Price shown at checkout" (no "From")                                                                                     |
| Seat selection: basket lines before the quote                                                      | `show-page.tsx` (`basketLine`)                                                                                                                                        | face price x seats                                         | all-in x seats, or "-"; face x seats only under a quoted total                                                            |
| Seat page pay bar / cart totals before the quote                                                   | `show-page.tsx`, `event-page.tsx`, `packages/web-kit/src/price-display.ts`                                                                                            | "$X + fees" or "-"                                         | "-"                                                                                                                       |
| Checkout breakdown, Review & pay, confirmation, order and ticket pages                             | `price-breakdown.tsx`, `booking/[id]/*`, `account/*`                                                                                                                  | quoted total largest, fees itemised                        | unchanged                                                                                                                 |
| Structured data                                                                                    | `apps/customer-web/lib/structured-data.ts`                                                                                                                            | all-in offer, none if any paid ticket lacks it             | unchanged                                                                                                                 |
| Android app: event cards (home, search)                                                            | `apps/customer-mobile/src/features/discovery/event-card.tsx`                                                                                                          | face price "From $24.00"                                   | "From $24.75 incl. fees", or "See prices"                                                                                 |
| Android app: movie showtimes                                                                       | `apps/customer-mobile/app/movie/[slug].tsx`                                                                                                                           | face price                                                 | all-in, or "See prices"                                                                                                   |
| Android app: event page ticket rows, "From", bottom bar total                                      | `apps/customer-mobile/app/event/[slug].tsx`                                                                                                                           | face prices, "before fees"                                 | all-in with "$24.00 ticket + $0.75 fees" under it, the all-in note, or "Price shown at checkout"; bar total all-in or "-" |
| Android app: seat legend, seat list, seat pay bar                                                  | `apps/customer-mobile/src/features/cinema/seat-legend.tsx`, `seat-list-view.tsx`, `app/session/[id]/seats.tsx`                                                        | face prices                                                | all-in, or "Price shown at checkout"; total all-in or "-"                                                                 |
| Android app: checkout before the quote                                                             | `apps/customer-mobile/app/checkout.tsx`                                                                                                                               | face line amounts and face "Tickets" subtotal              | all-in amounts or "-"; face amounts only under the quoted total                                                           |
| iOS app (UNBUILT, never released): cards, showtimes, event page, ticket selection, seat categories | `apps/customer-ios/ETicketsGo/Core/Models/Formatting.swift` (`PriceDisplay`), `Cards.swift`, `MoviesView.swift`, `EventDetailView.swift`, `TicketSelectionView.swift` | face prices                                                | same rules as Android; not compiled on Windows, so UNVERIFIED                                                             |
| Emails                                                                                             | worker / API templates                                                                                                                                                | amount charged and its breakdown, after purchase           | unchanged                                                                                                                 |

Tests that prove the rule:

- API: `apps/api/src/pricing/us-all-in-price-display.spec.ts` (every failure mode returns `WITHHELD`: no number;
  the card equals the checkout's one-ticket quote; India never withheld) and
  `apps/api/src/events/us-all-in-listing-load.spec.ts` (a failing card is `fromPriceMinor: null`,
  `fromPriceWithheld: true`; every other US card is above its face price; India cards keep the face price).
- Web: `packages/web-kit/src/price-display.test.ts` (withheld rules, saved cards, India never withheld) and
  `apps/customer-web/components/all-in-price.test.tsx` (card "See prices" with no digit, showtime pill, India
  markup byte-identical, French copy).
- Android: `apps/customer-mobile/src/features/pricing/__tests__/price-display.test.ts` (US never below the all-in
  figure, missing all-in = no number, India and an older API unchanged, and the RELEASED app's schemas parse the
  new API response; see below).
- iOS: `AllInPriceDisplayTests` in `apps/customer-ios/ETicketsGoTests/ModelAndMockTests.swift` (unbuilt).

On-screen check (branch API + customer-web on an isolated local database; one event moved to San Francisco at
$24.00 / $46.00 / $93.00, the seeded film's sessions to USD $20 / $30 / $45): the US card showed "From $24.75
incl. fees", the event page $24.75 / $47.22 / $94.95, and `/bookings/quote` for one ticket returned exactly
2475, 4722 and 9495 (two General tickets: 4899, below 2 x 2475). The seat map showed $21.41 / $32.12 / $47.42.
With the listing quote made to fail (`TAX_PROVIDER=external`), the same pages showed "See prices" and "Price
shown at checkout" and no dollar figure. India's card stayed "From Rs 799". Screenshots at 1440 and 390 px are
listed in the PR.

**API (additive only, older clients unaffected):**

- `priceDisplayMode` on event cards, event detail, showtime rows and seat layouts;
- `fromPriceIncludesFees` on event cards and showtime rows: true only when `fromPriceMinor` includes every
  mandatory fee;
- `fromPriceWithheld` (phase 2) on event cards and showtime rows: true when a paid ticket has no honest all-in
  figure; `fromPriceMinor` is then `null`;
- `allInPriceMinor` on each event-detail ticket type;
- `allInPriceMinorByPrice` on the seat layout.

On US events `fromPriceMinor` is the all-in figure, or `null` when it is withheld (phase 2; it was the face
price in phase 1). No field was removed or changed type: `fromPriceMinor` was already nullable, and `null`
already meant "no price to show".

**Installed Android apps (backward compatibility).** The released app (versionCode 16 and earlier) parses
these responses with zod objects that drop unknown keys, so the new fields cannot break it. A test parses the
new API response with frozen copies of the released schemas
(`apps/customer-mobile/src/features/pricing/fixtures/released-*.ts`). What an old app shows for a US event once
this API is live:

| Old app screen                             | Shows                                                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Event cards, search                        | "From $24.75" (the all-in figure, without the words "incl. fees"); nothing when withheld |
| Movie showtimes                            | the all-in figure, or nothing when withheld                                              |
| Event page ticket rows, "From", bottom bar | the FACE price ($24.00), with "before fees" on the bar: BELOW the total                  |
| Seat legend, seat list, seat pay bar       | FACE prices: BELOW the total                                                             |
| Checkout                                   | face line amounts until the quote arrives, then the quoted total and fee breakdown       |

So an old app still shows a face price for a US event on the event page and the seat screens. The API cannot
fix this without changing `priceMinor`, which old apps also use to build the cart. These screens become
compliant only with the first Play release built from this branch (versionCode 17 or later). The app has NO
minimum-version check today. Options (not implemented; owner decision):

1. Keep US events web-only (or unpromoted in the app) until most installs have updated.
2. Add a minimum-version check (an API field such as `minSupportedVersionCode`, and a "Please update" screen)
   in the next release. It only protects releases after that one, so it does not help vc16.
3. Use Google Play in-app updates (immediate flow) in the next release, same limit as option 2.
4. Ask Play Console to prompt updates (high-priority update) for the release that carries this change.

**Gaps that need an owner decision before US promotion:**

- **Mobile apps (OWNER DECISION).** Phase 2 adds the all-in display to the Android app (needs a Play
  release, see "Installed Android apps" above) and to the iOS app (never built or released; the Swift was
  written without a compiler and needs a Mac build and its tests run before any release).
- **Add-ons and bundles have no all-in price**: on US events they show no number until added, when the quote
  prices them with every fee. A server-side all-in price for them would let the page show a figure.
- **Price filters** (if a listing filter by price is offered) still compare face prices; not a displayed
  price, noted for completeness.

## Regulatory research (checked 2026-12-14)

### 1. Summary table

| Law                                                                        | Applies to                                                                                                                                 | Key requirement                                                                                                                                                                                                                                                                                    | Effective                                                                                                                                      | Source                                                                                  |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| FTC Rule on Unfair or Deceptive Fees, 16 CFR Part 464                      | Any business offering, displaying or advertising live-event tickets (or short-term lodging) to US consumers, incl. platforms and resellers | Every offer/display/ad that shows any price must clearly and conspicuously show the Total Price (all mandatory fees; may exclude government charges, shipping, optional add-ons), more prominently than any other pricing info; before consent to pay, disclose excluded fees and the final amount | 2025-05-12; no amendment found through 2026-12-14                                                                                              | eCFR Part 464; 90 FR 2166 (2025-01-10); FTC FAQ (May 2025)                              |
| California Civ. Code 1770(a)(29) (SB 478)                                  | All sellers of goods/services to CA consumers                                                                                              | Advertised/displayed/offered price must include all mandatory fees except government taxes/fees and actual shipping                                                                                                                                                                                | 2024-07-01                                                                                                                                     | CA AG "hidden fees" FAQ                                                                 |
| California ticket-specific all-in bills (SB 785 of 2023-24; AB 8 Friedman) | n/a                                                                                                                                        | NOT ENACTED. SB 785 moved to inactive file Aug 2024. AB 1349 (2026, signed 2026-09-27) is about speculative tickets/bots, not all-in pricing (per press; text UNVERIFIED)                                                                                                                          | n/a                                                                                                                                            | CA Assembly analyses; CalMatters 2026-09-27                                             |
| New York Arts & Cultural Affairs Law 25.07(4)                              | Operators, operator agents, licensees/resellers and platforms selling tickets to NY places of entertainment                                | Disclose total cost inclusive of all ancillary fees required to purchase, in the ticket listing BEFORE the ticket is selected; disclose service-charge portion in dollars; price may not increase during purchase (except reasonable delivery fee for non-electronic tickets)                      | 2022-08-29 (S.9461); text revised 2025-06-27 and 2026-07-03; Article 25 subds. marked "effective until July 1, 2027" (sunset/extender pattern) | nysenate.gov ACA 25.07                                                                  |
| Minnesota Stat. 325F.676 (HF 1989, 2024 c. 94)                             | Operators (incl. original sellers), resellers, online ticket marketplaces; exempt if < $5,000/yr aggregate                                 | Total cost inclusive of all fees and surcharges required to purchase, "at all times during the ticket listing and purchasing process"; components not more prominent / not same or larger size than total; no price increase after first shown                                                     | 2025-01-01                                                                                                                                     | revisor.mn.gov 325F.676                                                                 |
| Minnesota Stat. 325D.44 subd. 1a (general junk-fee law, 2024 c. 111)       | All industries                                                                                                                             | Advertised/displayed/offered price must include all mandatory fees/surcharges; may exclude government taxes and reasonable actual shipping                                                                                                                                                         | 2025-01-01                                                                                                                                     | revisor.mn.gov 325D.44; MN AG FAQ                                                       |
| Colorado HB24-1378 (ticket law; SB23-060 was VETOED 2023-06-06)            | Ticket sellers/resellers                                                                                                                   | Deceptive trade practice to sell without disclosing total cost incl. service charges/fees, or show components more prominently than total; no price increase after first displayed (exceptions); sales tax may be left out of disclosed total (per enrolled text, via search snippet)              | 2024-08-07                                                                                                                                     | leg.colorado.gov HB24-1378                                                              |
| Colorado HB25-1090, C.R.S. 6-1-737 (general drip-pricing law)              | All businesses                                                                                                                             | Single Total Price incl. all mandatory fees, more prominent than other pricing info; taxes/optional shipping as "other pricing information"; narrow "cannot reasonably be known" exception                                                                                                         | 2026-01-01                                                                                                                                     | leg.colorado.gov HB25-1090                                                              |
| Connecticut Gen. Stat. 53-289a (ticket service charges)                    | Anyone selling/reselling/facilitating tickets to CT entertainment events; MOVIES EXCLUDED                                                  | Total price incl. all service charges in the listing before the ticket is selected; dollar amount of service charges shown; components not more prominent / not same or larger font than total; no increase after selection (except delivery of paper tickets)                                     | 2023 amendment (date UNVERIFIED, likely 2023-10-01)                                                                                            | FindLaw text (current as of 2025-01-01); CGA OLR 2023-R-0184                            |
| Connecticut PA 25-44 (SB 3) Sec. on total price                            | All sellers of goods/services                                                                                                              | Advertised price must include all fees a person is required to pay, except taxes/government fees; variable fees may be added later only if their existence is disclosed at first display and amount before purchase                                                                                | 2026-07-01                                                                                                                                     | CGA PA 25-44 + bill summary; Kelley Drye summary                                        |
| Massachusetts 940 CMR 38.00 (AG junk-fee regs)                             | Sellers advertising/selling to MA consumers (all products)                                                                                 | Total Price (maximum price incl. all fees, excl. government charges and shipping) whenever pricing is presented, more prominently than other pricing info, and before collecting personal information; disclose nature/purpose/amount of fees                                                      | 2025-09-02                                                                                                                                     | mass.gov 940 CMR 38.00; AG guidance (pages 403 to tool; content via law-firm summaries) |
| Maine 8 MRSA 1301 subsec. 1-A (tickets)                                    | Ticket issuers (original sellers, except nonprofits) and resellers                                                                         | Total price incl. all mandatory fees whenever price is advertised or displayed; total more prominent; complete itemization with mandatory fees in SMALLER font than total; seat/section at purchase                                                                                                | PL 2023 c. 335; amended PL 2025 c. 354 (effective date UNVERIFIED, likely 2025-09-24 general effective date)                                   | legislature.maine.gov 8 MRSA 1301                                                       |
| Maine 10 MRSA 1250-P (lodging + tickets)                                   | Sellers of tickets/short-term lodging                                                                                                      | Total price incl. mandatory fees whenever price advertised/displayed, more prominent; no fee misrepresentation; DOES NOT APPLY to a seller that complies with 16 CFR Part 464                                                                                                                      | PL 2025 c. 311 (effective date UNVERIFIED)                                                                                                     | legislature.maine.gov 10 MRSA 1250-P                                                    |
| Federal TICKET Act (H.R. 1402)                                             | Would codify all-in ticket pricing                                                                                                         | NOT ENACTED: passed House 409-15 (Apr 2025); on Senate calendar; still pending Dec 2026                                                                                                                                                                                                            | n/a                                                                                                                                            | congress.gov H.R. 1402; TicketNews Dec 2026                                             |

---

### 2. Per-law detail

#### 2.1 FTC Rule on Unfair or Deceptive Fees, 16 CFR Part 464

Source text: 16 CFR 464.1-464.5 (90 FR 2166, Jan. 10, 2025). Effective 2025-05-12. No 2026 amendment or rescission
found. Enforcement is active: FTC v. StubHub, $10M settlement announced 2026-04-09 (SDNY), the first major
Part 464 settlement; the FTC faulted StubHub for not showing the total price in the first three pricing displays,
including a display that listed multiple fees but no total.

Key definitions (464.1):

- "Total price means the maximum total of all fees or charges a consumer must pay for any good(s) or service(s)
  and any mandatory ancillary good or service, except that government charges, shipping charges, and fees or
  charges for any optional ancillary good or service may be excluded."
- Government charges = fees or charges imposed on the transaction by a Federal, State, Tribal or local government.
  Sales tax may therefore be excluded from Total Price, but must be disclosed before payment (464.2(c)).
- Shipping charges = charges that reasonably reflect the cost of sending physical goods (not relevant to e-tickets).
- Clear and conspicuous: easily noticeable (difficult to miss) and easily understandable; must not be
  contradicted or mitigated by anything else in the communication; unavoidable for some media.

Requirements:

- 464.2(a): unfair and deceptive "to offer, display, or advertise any price of a covered good or service without
  clearly and conspicuously disclosing the total price." This is triggered by ANY price shown - listing cards,
  search results, event pages, ads, emails - not only checkout.
- 464.2(b): in any offer/display/ad that represents any price, the total price must be "more prominently than any
  other pricing information"; where the final amount of payment is displayed, the final amount must be at least
  as prominent as the total price.
- 464.2(c): before the consumer consents to pay, clearly and conspicuously disclose (1) the nature, purpose and
  amount of any fee excluded from total price (e.g. tax) and (2) the final amount of payment.
- 464.3: no misrepresentation of the nature, purpose, amount or refundability of any fee.
- 464.4: does not preempt state law that is more protective.

FTC staff FAQ (May 2025, non-binding staff guidance):

- Mandatory = fees people must pay "no matter what" or cannot reasonably avoid. Example given verbatim: "An online
  ticket retailer requires people to pay a fee to purchase live-event tickets online. The fee cannot be avoided
  and must be included in the total price."
- Card/payment processing fees: businesses "may charge or pass through credit card or other payment processing
  fees" where lawful. If the card is the only way to pay, "the credit card fee is mandatory and must be included
  in the total price." A fee is optional (may be excluded from Total Price but disclosed before payment and
  included in the final amount) only if there is "another viable payment method people can use at the same
  location or platform that doesn't incur a fee."
- Labels: "A business must describe what fees are for" and should "avoid vague phrases like 'convenience fees,'
  'service fees,' or 'processing fees.'" (Our "payment processing fee" and "booking fee" labels need a plain
  description of purpose next to them.)
- Lowest/"from" prices: "The theater may advertise the lowest available general admission total price only if
  people can actually buy tickets at that price." So a "from" price must be a real, purchasable all-in total.
- Varying fees: Total Price is the "maximum total" for the offer shown; the FAQ advises advertising the maximum
  total price applicable to the targeted area for location-based pricing; total must update as choices change.
- Itemization is allowed but "must not overshadow the total price."
- Per-ticket vs per-order total: not addressed in Rule or FAQ (UNVERIFIED / counsel question).

Penalty: civil penalties for knowing violations under 15 U.S.C. 45(m)(1)(A); 2025 max $53,088 per violation
(16 CFR 1.98). A 2026 Federal Register notice indicates no 2026 inflation adjustment (OMB M-26-11), so 2025
amounts continue (agency attribution of that notice UNVERIFIED). Also consumer redress (StubHub).

#### 2.2 California

Civ. Code 1770(a)(29) (SB 478, 2023), effective 2024-07-01. CA AG FAQ: "The price advertised to the consumer must
be the full price that the consumer is required to pay." Exclusions: taxes/fees government imposes on the
transaction, and shipping (not handling). Payment fees: "Generally, no, because a credit card processing fee is not
a mandatory fee if the customer can avoid the fee by paying a different way (e.g. cash.)" but "if a business only
accepts credit cards as a form of payment, then the credit card fee is mandatory and would have to be included in
the advertised price." Applies equally online and in stores. If the business does not know the price up front it
should wait to display a price. Penalties: CLRA private actions (damages, injunction, attorney fees) and UCL/FAL
civil penalties (up to $2,500 per violation under B&P 17206 - not re-verified this session).
Statute text on leginfo returned 403; requirement taken from AG FAQ.

Ticket-specific law: no California all-in ticket statute was enacted. SB 785 (Caballero, 2023-24) would have
required total price incl. all fees in any price quote/ad; it was ordered to the inactive file in Aug 2024.
AB 8 (Friedman) did not become law (UNVERIFIED final status). AB 1720 (2026, 10% resale cap incl. fees) was held
in Senate Appropriations Aug 2026. AB 1349 (Bryan) signed 2026-09-27: bans speculative ("ghost") tickets, bot
rules, limits on deceptive ticketing websites/ads; no all-in price provision reported (text UNVERIFIED; effective
date UNVERIFIED, likely 2027-01-01). Existing B&P 22502.2 (deliver at quoted price) is unrelated to fees.
Existing B&P 22507 covers refunds for cancelled events (not re-verified).

#### 2.3 New York - Arts & Cultural Affairs Law 25.07

Subd. 4 (from S.9461, signed 2022-06-30, effective 2022-08-29): operators/licensees/resellers/platforms "shall
disclose the total cost of the ticket, inclusive of all ancillary fees that must be paid in order to purchase" it,
and disclose in dollars "the portion of the ticket price ... that represents a service charge, or any other fee or
surcharge." "Such disclosure of the total cost and fees shall be displayed in the ticket listing prior to the ticket
being selected" for purchase. "The price of the ticket shall not increase during the purchase process" except
reasonable delivery fees for non-electronic tickets disclosed before payment.

- Timing: STRICTER than FTC on the listing - the all-in total must be in the listing before selection.
- Tax: the statute has no express government-charge exclusion; whether NY sales tax on admissions must be inside
  the listing total is UNVERIFIED (counsel question).
- Refunds: subd. 2 requires resellers to guarantee full refunds (incl. fees) for cancelled events/denied entry.
- Revisions: nysenate.gov shows revisions dated 2025-06-27 and 2026-07-03; the subd. 1-4 text is marked
  "Effective until July 1, 2027" (Article 25 is periodically extended). No substantive change to subd. 4 found;
  pending 2025 bills A8659 / S8221 amend other parts (enactment UNVERIFIED).
- Penalty: Article 25 enforced by AG/DOS (civil penalties, license consequences) - amounts not re-verified.

#### 2.4 Minnesota

325F.676 (2024 c. 94, HF 1989 "Taylor Swift law"), effective 2025-01-01. Subd. 2(a): an operator, ticket reseller
or online ticket marketplace must disclose "the total cost of the ticket, inclusive of all fees and surcharges that
must be paid in order to purchase the ticket" and "the portion of the ticket price that represents a service
charge"; disclosure "at all times during the ticket listing and purchasing process." Subd. 2(b): price may not
increase after first shown (except reasonable delivery fees for non-electronic tickets); components "must not be
presented more prominently or in the same or larger size than the total price." Subd. 2(f): exempts persons with
annual aggregate transactions under $5,000. Also refund-policy disclosure (resellers), speculative/presale limits.
Enforcement: Commerce Commissioner under 45.027 (civil penalties up to $10,000 per violation - not re-verified).
No 2025/2026 amendment shown on the 2026 statutes page. 2026 bills HF 4250/SF 4868 (resale cap) - status UNVERIFIED.
Tax inclusion: statute silent on taxes ("fees and surcharges") - UNVERIFIED whether sales tax must be in total.
General law 325D.44 subd. 1a (2025-01-01) also requires mandatory fees in advertised price (taxes and actual
shipping excluded). MN AG FAQ treatment of card surcharges: UNVERIFIED (PDF unreadable to tool).

#### 2.5 Colorado

- SB23-060 (tickets): VETOED by Gov. Polis 2023-06-06; did not become law.
- HB24-1378 (tickets), signed 2024-06-05, effective 2024-08-07 (SL 2024 ch. 400). Deceptive trade practice to sell
  a ticket without disclosing the total cost including service charges/fees, to display those less prominently
  than (or components more prominently than) the total, to make misleading disclosures of components, or to
  increase price after it is first displayed (exceptions; per enrolled text as seen in search snippets: delivery
  fees for paper tickets and sales tax may be excluded). Refund guarantees for certain cases. Exact C.R.S. section
  numbers (6-1-718 amended / new section) UNVERIFIED - enrolled PDF unreadable to tool.
- HB25-1090, C.R.S. 6-1-737, effective 2026-01-01 (signed 2025-04-21). Total Price = "the maximum total of all
  amounts, including fees and charges, that a person must pay" incl. mandatory ancillary goods/services; must be
  more prominent than other pricing info whenever a price is advertised; taxes and optional shipping may be shown
  as "other pricing information"; exception only where total cannot reasonably be known (then disclose factors).
  Commentary: a fee is optional only if reasonably avoidable within the transaction itself. Enforcement under the
  Colorado Consumer Protection Act (AG civil penalties; consumer demand-letter procedure and suits).

#### 2.6 Connecticut

- Gen. Stat. 53-289a (as amended 2023): "service charge" = any fee designated administrative fee, service fee,
  surcharge or similar. Anyone who sells, resells or facilitates sale must disclose the total ticket price, which
  "shall include all service charges required to purchase such ticket," plus the dollar amount of service charges,
  in the listing before the ticket is selected; no increase between selection and purchase (paper-ticket delivery
  exception); no disclosure more prominent than, or in a font as large or larger than, the total. Subsec. (e):
  a MOVIE is not an entertainment event under this section. Penalty: UNVERIFIED (CUTPA/chapter penalty). Text from
  FindLaw (current as of 2025-01-01); cga.ct.gov failed TLS verification. 2025 HB 7182 / 2026 HB 5125 proposed
  further ticket rewrites - enactment UNVERIFIED.
- PA 25-44 (SB 3), signed 2025-06-10: general total-price rule effective 2026-07-01. Price must include every fee a
  person is required to pay; taxes/government fees may be left out if disclosed before purchase; fixed shipping
  arguably must be included; a fee that depends on buyer choices or cannot feasibly be calculated may be added
  later only if its existence is disclosed at the initial price display and its amount before purchase. CUTPA
  violation.

#### 2.7 Massachusetts

940 CMR 38.00 (AG regulations under G.L. c. 93A), effective 2025-09-02. Total Price = maximum price the consumer
must pay incl. all fees/charges, excluding government charges and shipping. Must be disclosed whenever pricing is
presented, more prominently than other pricing information, and before requiring the consumer to provide personal
information; disclose nature, purpose and amount of fees and whether optional; card processing fees count as
mandatory where no other viable payment method exists (per Kelley Drye summary of AG guidance). Penalty: c. 93A,
AG civil penalties up to $5,000 per violation; private actions. AG guidance documents (July 2025 and a file named
"...2026123", possibly a 2026 update) returned 403 - contents UNVERIFIED. No MA ticket-specific all-in statute found;
existing G.L. c. 140 Sec. 185A et seq. (licensed ticket resellers, service-charge limits) not re-verified.

#### 2.8 Maine

- 8 MRSA 1301 (PL 2023 c. 335; amended PL 2025 c. 354). Ticket issuer (original seller; excludes nonprofit
  corporations) or reseller must: (A) clearly and conspicuously disclose total price incl. all mandatory fees
  "whenever the price is advertised or displayed"; (B) display total more prominently than other pricing info in
  all ads/offers/displays; (C) "Provide a complete itemization of the total price" with the nature, purpose and
  amount of each mandatory fee "in a font size smaller than that of the total price"; (D) seat/section at purchase.
  Total price = maximum total a consumer must pay, shipping and government charges excludable. Mandatory fee
  includes service and convenience fees. Resale marketplace fee capped at 10% of original total price; speculative
  tickets banned; reseller refunds. AG enforcement; unfair trade practice (5 MRSA 207).
- 10 MRSA 1250-P (PL 2025 c. 311): same all-in rule for tickets and short-term lodging, but expressly does not
  apply to a seller that complies with 16 CFR Part 464.
- Effective dates of the 2025 chapters: UNVERIFIED (non-emergency 2025 laws generally effective 90 days after
  adjournment, believed 2025-09-24). "LD 1705" could not be matched; the 2023 law is PL 2023 c. 335.

---

### 3. Surcharge / processing-fee notes

Background: our 2% fee is charged on every online order regardless of payment method. State "surcharge" laws
generally regulate an extra charge for paying by CREDIT CARD instead of cash. Whether a method-neutral online
processing fee is a "surcharge" is a counsel question, especially where the box office sells the same tickets
for cash without the fee.

- Maine 9-A MRSA 8-509: seller "may not impose a surcharge on a cardholder who elects to use a credit card or
  debit card"; surcharge = "any means of increasing the regular price to a cardholder that is not imposed on a
  customer paying by cash." (Verified on legislature.maine.gov.) Note debit cards included.
- Massachusetts G.L. c. 140D Sec. 28A(a)(2): no seller may impose a surcharge on a cardholder who elects to use a
  credit card in lieu of cash, check or similar means; cash discounts allowed if offered to all and disclosed.
  (Verified on malegislature.gov.)
- Connecticut Gen. Stat. 42-133ff: credit card surcharge ban (secondary sources; cga.ct.gov text not retrieved -
  UNVERIFIED wording).
- Colorado C.R.S. 5-2-212 (SB21-091, effective 2022-07-01): surcharges allowed on credit cards only, capped at 2% of
  the total cost or (alternative in (1)(c)(II)) the seller's processing cost; not on cash, check, debit or gift
  card; one surcharge per transaction; separate receipt line. A 2025 AG administrator letter addresses an
  amendment - contents UNVERIFIED (PDF unreadable). Which cap governs after 2025: UNVERIFIED.
- New York GBL 518 (amended effective 2024-02-11; nysenate revision 2024-02-16): credit card surcharge allowed
  only if the seller clearly and conspicuously posts the total price for using a credit card (dollars and cents),
  surcharge not more than the card company charges the seller; civil penalty up to $500 per violation.
- California Civ. Code 1748.1: retailer may not impose a surcharge for credit card use (cash discounts allowed);
  Ninth Circuit in Italian Colors v. Becerra (2018) held it unconstitutional as applied to certain dual-price
  communications - status of enforcement UNVERIFIED this session. CA AG SB 478 FAQ treats an avoidable card fee as
  non-mandatory, an unavoidable one as mandatory (must be in advertised price).
- Card network rules (e.g. Visa surcharge cap at lower of cost or 3%; no debit surcharges) also apply - not legal
  research, verify with the acquirer (Stripe).

Practical reading: under the FTC Rule (and CA, CO, MA, CT, ME, MN, NY all-in laws), because every online buyer
pays the 2% fee whatever method they use, it is a mandatory fee and belongs inside the displayed all-in price.
Once it is inside the all-in price and not tied to card choice, the surcharge-ban risk is lower, but not zero in
ME/MA/CT if a cash price without the fee exists at a box office.

---

### 4. Open questions for counsel

1. Mandatory status: since every online payment method incurs the 2% processing fee, confirm it is a mandatory
   fee under 16 CFR 464 and all state laws (we assume yes), so it must be inside every displayed price. Does an
   organizer's box-office cash sale without the fee change this? (FTC FAQ looks only at "the same location or
   platform".)
2. Labels: FTC FAQ calls "processing fees" / "service fees" / "convenience fees" vague. What description of the
   booking fee and processing fee satisfies 464.3 and 940 CMR 38 (nature and purpose)?
3. Cost-recovery gross-up: if the processing fee becomes a per-currency gross-up that varies with order total
   (non-linear), is per-ticket all-in display still accurate when buying N tickets? Is showing the per-ticket
   maximum ("maximum total") acceptable, and must the cart total never exceed the sum shown?
4. "From" prices on listing cards, search, SEO pages, emails and ads: confirm a "from $X" must be the lowest
   actually purchasable all-in total (ticket + booking fee + processing fee), per FTC FAQ, and that NY/CT require
   the all-in figure in the listing before selection.
5. Per-ticket vs per-order: may the prominent figure be per ticket while the order total appears at checkout?
   Any state requiring per-order totals earlier?
6. Sales tax: FTC, CA, MA, ME, CO (HB24-1378, HB25-1090) and CT allow excluding government taxes if disclosed
   before payment. NY ACAL 25.07(4) and MN 325F.676 have no express tax carve-out - must NY/MN listing totals
   include sales/amusement tax?
7. Itemization format: ME requires full itemization with fees in a SMALLER font than the total; MN/CT bar
   components in the same or larger size than the total. Confirm one global design (total largest; components
   smaller) satisfies all.
8. Surcharge bans: is a method-neutral online processing fee a "surcharge" under ME 9-A 8-509, MA c. 140D 28A,
   CT 42-133ff, CA 1748.1? Does CO 5-2-212's 2% cap apply to it? Does NY GBL 518 posting apply?
9. Maine 10 MRSA 1250-P exempts FTC-compliant sellers but 8 MRSA 1301 does not - confirm both apply to tickets
   and which effective dates govern.
10. Massachusetts: total price before collecting personal information - does our sign-in / guest-email step
    occur before the all-in total is shown anywhere?
11. Connecticut 53-289a excludes movies; PA 25-44 general rule (2026-07-01) still applies to cinema tickets -
    confirm.
12. Marketplace vs organizer: who is the "seller/operator" responsible (platform, organizer, both) under each law,
    and should organizer terms allocate this?
13. Refundability: under 464.3 and state laws, must we state whether booking/processing fees are refunded on
    cancellation, and does that match our cancellation-fee policy?
14. Pending law: federal TICKET Act (H.R. 1402) and any 2027 state bills (CA, NY extender, MN resale cap) - watch.

---

### 5. Sources (all accessed 2026-12-14)

Federal

- eCFR 16 CFR Part 464 (via eCFR renderer API): https://www.ecfr.gov/api/renderer/v1/content/enhanced/current/title-16?part=464
- eCFR browse page: https://www.ecfr.gov/current/title-16/chapter-I/subchapter-D/part-464
- Federal Register final rule, 90 FR 2166 (2025-01-10): https://www.govinfo.gov/content/pkg/FR-2025-01-10/html/2024-30293.htm
- FTC FAQ (May 2025): https://www.ftc.gov/business-guidance/resources/rule-unfair-or-deceptive-fees-frequently-asked-questions
- FTC StubHub press release (2026-04-09): https://www.ftc.gov/news-events/news/press-releases/2026/04/stubhub-refunding-10-million-fees-consumers-after-deceptive-ticket-pricing
- Civil penalty amounts, 16 CFR 1.98 / 2025 adjustment: https://www.federalregister.gov/documents/2025/01/17/2025-01361/adjustments-to-civil-penalty-amounts
- 2026 no-adjustment notice (agency UNVERIFIED): https://public-inspection.federalregister.gov/2026-18853.pdf
- TICKET Act H.R. 1402: https://www.congress.gov/bill/119th-congress/house-bill/1402 ; status note: https://www.ticketnews.com/2026/12/niva-again-opposes-bipartisan-ticket-act/

California

- CA AG SB 478 FAQ: https://oag.ca.gov/hiddenfees
- Civ. Code 1770 (403 to tool): https://leginfo.legislature.ca.gov/faces/codes_displaySection.xhtml?lawCode=CIV&sectionNum=1770
- SB 785 analyses: https://apcp.assembly.ca.gov/media/855 ; https://sjud.senate.ca.gov/sites/sjud.senate.ca.gov/files/sb_785.pdf
- AB 1349 signing (CalMatters 2026-09-27): https://calmatters.org/politics/2026/09/newsom-signs-ticket-resale-law/
- AB 1720 status: https://calmatters.digitaldemocracy.org/bills/ca_202520260ab1720

New York

- ACA Law 25.07: https://www.nysenate.gov/legislation/laws/ACA/25.07
- GBL 518: https://www.nysenate.gov/legislation/laws/GBS/518
- DOS reseller reminder: https://dos.ny.gov/ticket-reseller-reminder

Minnesota

- Minn. Stat. 325F.676: https://www.revisor.mn.gov/statutes/cite/325F.676
- 2024 c. 94: https://www.revisor.mn.gov/laws/2024/0/94/
- Minn. Stat. 325D.44 subd. 1a: https://www.revisor.mn.gov/statutes/2024/cite/325D.44/subd/325D.44.1a
- MN AG price transparency FAQ: https://www.ag.state.mn.us/Price-Transparency/PriceTransparencyLaw_FAQ.pdf

Colorado

- SB23-060 (vetoed): https://leg.colorado.gov/bills/SB23-060
- HB24-1378: https://leg.colorado.gov/bills/hb24-1378
- HB25-1090: https://leg.colorado.gov/bills/HB25-1090 ; summary: https://www.clarkhill.com/news-events/news/what-is-colorados-junk-fee-ban-compliance-checklist-for-hotels-restaurants-hospitality-businesses-hb-25-1090/
- C.R.S. 5-2-212: https://law.justia.com/codes/colorado/title-5/consumer-credit-code/article-2/part-2/section-5-2-212 ; AG letter: https://coag.gov/app/uploads/2025/05/Administrators-Interpretive-Opinion-Letter-Amendment-of-Surcharge-Statute.pdf

Connecticut

- Gen. Stat. 53-289a (FindLaw, current as of 2025-01-01): https://codes.findlaw.com/ct/title-53-crimes/ct-gen-st-sect-53-289a/
- OLR 2023-R-0184: https://prdext3.cga.ct.gov/2023/rpt/pdf/2023-R-0184.pdf
- PA 25-44: https://cga.ct.gov/2025/act/pa/pdf/2025PA-00044-R00SB-00003-PA.pdf ; summary: https://www.cga.ct.gov/2025/SUM/PDF/2025SUM00044-R02SB-00003-SUM.PDF
- Kelley Drye on PA 25-44: https://www.kelleydrye.com/viewpoints/blogs/ad-law-access/connecticut-requires-prices-to-include-most-fees
- Gen. Stat. 42-133ff (chapter 735a): https://www.cga.ct.gov/current/pub/chap_735a.htm

Massachusetts

- 940 CMR 38.00: https://www.mass.gov/regulations/940-CMR-3800-unfair-and-deceptive-fees
- AG guidance: https://www.mass.gov/doc/guidance-on-junk-fee-regulations-940-cmr-3800/download ; https://www.mass.gov/doc/guidance-with-respect-to-unfair-and-deceptive-fees-2026123/download
- Summaries: https://www.morganlewis.com/pubs/2025/03/massachusetts-attorney-general-issues-expansive-junk-fees-rule ; https://www.kelleydrye.com/viewpoints/blogs/ad-law-access/what-we-learned-from-massachusetts-junk-fee-regulation-update
- G.L. c. 140D Sec. 28A: https://malegislature.gov/Laws/GeneralLaws/PartI/TitleXX/Chapter140D/Section28A

Maine

- 8 MRSA 1301: https://legislature.maine.gov/legis/statutes/8/title8sec1301.html
- 10 MRSA 1250-P: https://legislature.maine.gov/statutes/10/title10sec1250-P.html
- 9-A MRSA 8-509: https://legislature.maine.gov/statutes/9-A/title9-Asec8-509.html
