# Customer feature parity: Web, Android, iOS

Customer-facing features only; organizer and admin consoles are out of scope. Audited on
2026-12-12 against the code on `feat/ios-release-readiness-dec`.

- **Web:** `apps/customer-web`. Paths starting `W/` mean `apps/customer-web/app/[locale]/`.
- **Android:** `apps/customer-mobile` (Expo). Paths starting `M/`.
- **iOS:** `apps/customer-ios/ETicketsGo`. Paths starting `I/`.

Legend:
- ✅ present
- 🟡 partial (see note)
- ❌ missing
- **(new)** added to iOS in this change

## Matrix

| # | Feature | Web | Android | iOS | Evidence and notes |
| --- | --- | --- | --- | --- | --- |
| 1 | Discovery / home feed | ✅ | ✅ | ✅ | W/page.tsx, `components/discover-home.tsx` · M/app/(tabs)/index.tsx · I/Features/Home/HomeView.swift |
| 2 | Search | ✅ | ✅ | ✅ | W/events/events-page.tsx · M/app/(tabs)/search.tsx · I/Features/Explore/ExploreView.swift |
| 3 | Filters | ✅ category, date, free only; movies: format and time of day | 🟡 category only | 🟡 category only | I/Features/Explore/ExploreView.swift (`FilterChip`). The date and free filters are web-only |
| 4 | City / country | ✅ | ✅ | ✅ | `web-kit` CityPicker · M/src/features/location/city-picker.tsx · I/Features/Home/CityPickerView.swift |
| 5 | Movies list and showtimes | ✅ | 🟡 no movies list, home band only | ✅ | W/movies/* · M/app/movie/[slug].tsx · I/Features/Movies/MoviesView.swift (tab plus showtimes) |
| 6a | Age limit | ✅ "Age limit: 18+" | ✅ "Age 18+" | ✅ **(new)** "Age limit: 16+" | `components/event-details.tsx:112` · M/app/event/[slug].tsx:532 · I/Features/EventDetail/EventDetailView.swift (`ageLimitText`) |
| 6b | Terms and conditions | ✅ numbered list plus agree note | 🟡 raw text | ✅ **(new)** numbered list, "By booking, you agree…" | event-details.tsx `TermsRow` · I/…/EventDetailView.swift, `EventDetail.terms` |
| 6c | Artists / line-up | ✅ name, role, bio | 🟡 names only | ✅ **(new)** name, role, bio | event-details.tsx `ArtistsCard` · I/…/EventDetailView.swift `ArtistRow` |
| 6d | Verified organizer badge | ✅ | ✅ (icon) | ✅ **(new)** seal plus "Verified organizer" | event-details.tsx:294 · M/app/event/[slug].tsx:226 · I/DesignSystem/Components.swift `VerifiedOrganizerBadge` |
| 6e | DEMO/TEST content label | ✅ "Sample event" / "Test event" | ✅ | ✅ **(new)** on the event page and cards | `components/content-label-badge.tsx` · M/src/features/events/content-label.tsx · I/DesignSystem/Components.swift `ContentLabelBadge`. The API sends none in production |
| 6f | Image gallery | ✅ | ❌ | ✅ **(new)** swipeable page view, tap for full screen | W/events/[slug]/event-page.tsx:598-620, 956-1000 · I/Features/EventDetail/EventGallery.swift; `EventDetail.images` / `.gallery` decode `images[]` (event-image.ts `eventImagesView`). One image, or none, keeps the single cover |
| 6g | Refund policy | ✅ | ✅ | ✅ | I/…/EventDetailView.swift "Refund policy" |
| 6h | Map / address | 🟡 link | 🟡 link | 🟡 link | All three link out (Google Maps / Apple Maps). iOS: `EventDetailView.mapsURL` |
| 6i | Seller line | ✅ | ❌ | ✅ | I/…/EventDetailView.swift "Sold by …" |
| 6j | Organizer profile (logo, bio, links, page) | ✅ | ❌ | ✅ **(new)** native profile: logo, verified, Follow, about, links, their events | W/organizers/[id]/organizer-page.tsx · GET `/public/organizers/:id` (public-events.service.ts `organizer`) · I/Features/Organizer/OrganizerView.swift, reached from the event page's organizer block. Hidden when `/capabilities` says `organizerProfiles: false`. No cover image or follow preferences yet |
| 6k | Share event | ✅ | ✅ | ✅ **(new)** | `components/share-dialog.tsx` · M/app/event/[slug].tsx:679 · I/…/EventDetailView.swift `ShareLink` (`shareURL`) |
| 7 | Seat maps | ✅ seats plus sectioned venues | 🟡 cinema grid only; sectioned says "use the website" | ✅ seats, sectioned, boxes sold whole | I/Features/Booking/TicketSelectionView.swift `SeatPicker` |
| 8 | Hold and countdown | ✅ | ✅ | ✅ | I/Features/Booking/CheckoutView.swift (`holdExpiresAt`) |
| 9 | Discount codes | ✅ | ✅ | ✅ | I/…/TicketSelectionView.swift `couponField` |
| 10 | Pay at venue (cash) | ✅ | ❌ | ✅ | I/…/TicketSelectionView.swift payment picker |
| 11 | Checkout provider | ✅ Stripe plus Razorpay | ✅ Stripe hosted plus Razorpay native | 🟡 Stripe hosted; Razorpay "not yet" | I/Core/Booking/BookingModels.swift. **Razorpay SDK is another agent's work** |
| 12 | Receipts / tax invoice | ✅ `W/account/receipts` | ❌ | ✅ **(new)** per booking, Quick Look (print/share) | API `GET /receipts/booking/:id`, `GET /receipts/:id/html`. I/Features/Bookings/ReceiptPreview.swift |
| 13 | Booking history | ✅ | ✅ | ✅ | I/Features/Bookings/BookingsView.swift |
| 14 | Tickets, QR, offline | ✅ (+ Wallet, print) | 🟡 QR plus offline, no Wallet | 🟡 QR plus offline, no Wallet | I/Features/Tickets/MyTicketsView.swift, I/Core/Data/OfflineTicketStore.swift |
| 15 | Ticket transfer / assign attendee | ✅ | ❌ (notice only) | ✅ **(new)** invite by email, assign directly, transfer link, pending links with revoke, claim a received invite or transfer | W/account/bookings/[bookingId]/tickets, `components/assign-attendee-dialog.tsx`, `components/share-dialog.tsx`, W/invite/[token], W/share/[token] · I/Features/Tickets/TicketTransferViews.swift (`SendTicketSheet`, `ClaimTicketView`), I/Core/Transfer/TicketTransfer.swift (endpoints, `TicketTransferRules`). API: POST `/tickets/:id/attendee`, `/tickets/:id/invite`, `/tickets/:id/share`, GET `/tickets/:id/shares`, POST `/shares/:id/revoke`, `/public/share/:token`, `/attendee-invites/:token/accept`, `/decline`. Writes follow `bookingWritesPermitted`. A received link opens the app only via the paste sheet or a link handed to it: the website's apple-app-site-association does not list /invite or /share yet |
| 16 | Refunds / cancellation | ✅ | ✅ | ✅ | I/Features/Bookings/BookingsView.swift `RefundSection`, `RefundRequestSheet` |
| 17 | Profile edit | ✅ name, phone (OTP) | ❌ | 🟡 name, country (no phone) | I/Features/Profile/ProfileView.swift `EditProfileView` |
| 18 | Notification preferences | ✅ | ✅ | ❌ | **Push groundwork is another agent's work.** The placeholder "Soon" row was removed (App Review 2.1) |
| 19 | Account deletion | 🟡 instructions page only | ✅ | ✅ (copy brought level with Android) | I/…/ProfileView.swift `DeleteAccountView` |
| 20 | Support / help | ✅ /help, /contact, forms | ✅ in-app form (POST /support) | 🟡 links to /help and **/contact (new)** | I/…/ProfileView.swift "Support" section |
| 21 | Legal (terms, privacy, refunds) | ✅ | ✅ links | ✅ links, **plus refunds (new)** and terms/privacy on sign-in **(new)** | I/…/ProfileView.swift, I/Features/Auth/SignInView.swift `legalNotice` |
| 22 | Sign-in methods | email plus phone OTP | email plus phone OTP | email plus phone OTP | No third-party login anywhere, so guideline 4.8 (Sign in with Apple) does not apply |
| 23 | Forgot password | ✅ | 🟡 opens the website | 🟡 **(new)** opens the website | I/…/SignInView.swift `signIn.forgotPassword` |
| 24 | Saved events / following organizers | ✅ | ❌ | ✅ **(new)** heart in the event toolbar and on long-press of cards; Account > Saved events and Following | W/account/saved, W/account/following, `components/follow-button.tsx`, `lib/saved.ts` · I/Features/Saved/*, I/Features/Organizer/FollowButton.swift, FollowingView.swift. Saved events are kept on the device, as the website keeps them in the browser (the API has no saved-events endpoint), and hidden when `/capabilities` says `savedEvents: false`. Follows are the account's (`/me/following`) and pass the usual write gate (QA: approved test accounts only). The per-organizer email preferences are web-only |
| 25 | Become an organizer | ✅ | ✅ | ❌ | M/app/account/become-organizer.tsx |
| 26 | Guest checkout / claim | ✅ | ❌ | ❌ | W/booking/find, `components/guest-buyer.tsx` |
| 27 | Online events | 🟡 "Online" label | 🟡 "Online" label | ✅ label, plus App Store gating | iOS doesn't sell paid online tickets (docs/app-store-payments.md). No platform has a join link |
| 28 | Reviews and ratings | ✅ | ❌ | ❌ | W/events/[slug]/event-page.tsx:178 |
| 29 | Add to calendar | ✅ | ❌ | ✅ **(new)** system event editor (EventKitUI) on the confirmation, booking and ticket screens | Web: `.ics` from web-kit `buildIcsDataUrl` (confirmation and ticket pages). I/Features/Calendar/AddToCalendar.swift (`CalendarEntry`, `CalendarEventEditor`): venue time zone, session end or start + 2 h as on the web, venue, event-page URL, the web's note. No calendar permission is requested (iOS 17+ editor runs out of process); `NSCalendarsWriteOnlyAccessUsageDescription` is in Info.plist |
| 30 | Push notifications | ✅ (web push) | ✅ | ❌ | Another agent's work |
| 31 | Language switch | ✅ en, fr-CA | ❌ | ❌ | `components/language-switcher.tsx` |

## Fixed in iOS in this change

- **Event page**
  - Age limit
  - Terms and conditions as a numbered list
  - Artists with role and bio
  - Verified-organizer badge
  - DEMO/TEST content-label badge (also on event cards)
  - Share
- **Receipts and tax invoices** on booking detail, from the existing customer endpoints. A
  receipt opens in Quick Look, which can print or share it; the file is temporary,
  complete-protection and deleted on close.
- **Support:** "Contact us" (/contact) and "Refund policy" (/refunds) links.
- **Sign-in:** "Forgot your password?" (website, as on Android), and terms/privacy links on the
  sign-in sheet.
- **Booking history:** the empty state already promised receipts; now it's true.

## Remaining gaps (iOS), with size estimates

| Gap | Size | Notes |
| --- | --- | --- |
| Notification preferences | S (1–2 days) | `GET/PUT /me/notification-preferences`; pairs with the push groundwork |
| Profile: phone number (attach and verify) | M (3–4 days) | OTP routes exist; needs a verify sheet |
| Image gallery | S (1–2 days) | Decode `images[]`; paged `TabView` plus a full-screen viewer |
| Organizer profile (logo, bio, links, page) | M (3–5 days) | Decode the extra organizer fields; organizer page via `/public/organizers/:id` |
| Date and "free only" filters in Explore | S (1–2 days) | `dateFrom`/`dateTo`/`freeOnly` already on `/public/events` |
| Apple Wallet passes | M (1 week) | `/wallet/passes` exists; needs a pass-type certificate (owner) |
| Ticket transfer / assign attendee | M–L (1–2 weeks) | Invite and claim flows plus universal link `/invite/:token` |
| Saved events and following organizers | M (1 week) | Endpoints exist on the web; heart and follow buttons plus lists |
| Add to calendar | S (1 day) | EventKit (needs `NSCalendarsWriteOnlyAccessUsageDescription`) |
| Reviews and ratings | M (1 week) | Read and write; moderation rules from the web |
| In-app support form | S (1–2 days) | Public `POST /support`, as on Android |
| Guest checkout | L | Needs a human check on the guest route, and an owner decision |
| Become an organizer | S–M | Low priority for the customer app |
| Language switch (fr-CA) | L | String catalog and translations |
| Razorpay | — | Another agent's work |
| Push notifications | — | Another agent's work |
| IAP for online events | L (3–4 weeks) | Only if the owner wants online events sold in iOS (see app-store-payments.md) |

## Also found (not iOS)

- **Web receipts page.** `KIND_LABEL` maps `INVOICE`, but the API's kind is `TAX_INVOICE`, so a
  tax invoice probably shows the raw text "TAX_INVOICE" (W/account/receipts/page.tsx:30-34). iOS
  maps both.
- **Web account deletion.** It is instructions only (W/delete-account); there's no delete button
  on the web.
