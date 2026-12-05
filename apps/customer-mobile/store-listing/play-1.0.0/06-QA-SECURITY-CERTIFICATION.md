# QA and security certification: ETicketsGo Android 1.0.0 (versionCode 12)

Date: 2026-12-05. Build: EAS 47fbe2a1, main 312c9190 (PRs 716, 717 and 718 merged).
Supersedes the versionCode 11 certification. Every check run on vc11 was repeated on vc12,
and this time the app was also run on a physical phone.

## 1. Verdict

| Track                       | Decision  | Why                                                                                                                                                                                                                                                                                                                                |
| --------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Internal testing (vc12)** | **GO**    | Signed, verified, production-configured bundle from a CI-green main. The vc11 defects D1-D3 are fixed and were checked on a physical phone. Razorpay and Stripe payments both completed in the app (test mode, QA). No release-blocking defect is open.                                                                            |
| **Production submission**   | **NO-GO** | Production lists one paid event in Hyderabad and nothing in the US, so a reviewer outside India sees an empty Home (D5). No reviewer account. App Links are not set (assetlinks.json returns 404). The Stripe return lands on a web page (D6). The India grievance officer is not named. See `08-RELEASE-CHECKLIST.md`, section B. |

## 2. Static and build checks

| Check                        | Result                                                                                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI on main 312c9190          | Full `CI` run 47551528358 (lint, typecheck, unit, integration, e2e, migration drift): success. `Mobile CI` run 47551013061: success                         |
| PRs 716/717/718 before merge | All required checks green, mergeable, only the intended files changed                                                                                       |
| `typecheck:mobile`, eslint   | 0 errors                                                                                                                                                    |
| Jest (app)                   | 339/339 on 716 + 717 together                                                                                                                               |
| AAB manifest (bundletool)    | com.eticketsgo.customer, 1.0.0 (12), min 24 / target 36 / compile 36. Permissions identical to vc11                                                         |
| Version assignment           | EAS remote versioning, auto-increment: 11 to 12. Same EAS project, same production profile                                                                  |
| Signature                    | `jarsigner -verify`: jar verified. Upload certificate SHA-256 86:D8:AE:AD:...:D5:E3:2A, SHA-1 F0:BD:24:C3:...:9A:60:8C (unchanged since vc3)                |
| 16 KB page size              | `PAGE_ALIGNMENT_16K`. 104 native libraries (26 per ABI); every 64-bit library has LOAD alignment of at least 16 KB. Universal APK `zipalign -c -P 16 4`: OK |
| Release hygiene              | Not debuggable, no cleartext flag, no dev launcher or dev menu, no keystore, source map, google-services or .env file in the bundle                         |
| Embedded configuration       | env production, API `https://api.eticketsgo.com/api`, web host `www.eticketsgo.com`, Sentry off, push off                                                   |
| JavaScript bundle scan       | No QA or UAT host. No Razorpay, Stripe or webhook key. No private key                                                                                       |
| Fixes present in the bundle  | "Still setting up your payment", `PAYMENT_SETUP_UNCONFIRMED` and "still goes through" are present. "You have not been charged" is gone                      |

## 3. Functional certification on a physical phone

**Phone.** Motorola moto g31, Android 12 (API 31), 1080 x 2400 at 420 dpi, over USB.

**Builds.**

- A: the production build, a universal APK made from the vc12 AAB and re-signed with a local
  debug key, run against the production API. It was uninstalled afterwards.
- B: the QA build of the same commit (EAS af016dc3, main 312c9190), run against QA, where
  demo events and test-mode payments exist.

| Area                                               | Build | Result               | Notes                                                                                                                       |
| -------------------------------------------------- | ----- | -------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Launch against the production API                  | A     | PASS, with defect D5 | With "All cities" in the US: "No events are on sale yet". Choosing Hyderabad shows Crochet Social                           |
| Event page, ticket choice, guest checkout          | A     | PASS                 | A guest sees "Sign in to book"                                                                                              |
| Checkout discount code with the keyboard open (D3) | A     | PASS                 | The field and "Apply code" stay above the keyboard                                                                          |
| Price breakdown                                    | A     | PASS                 | Rs 249 + 4.98 = Rs 253.98, the same as the Pay button. No tax line (known: GST is not on in production)                     |
| Session kept since 2026-11-11 (renewal)            | B     | PASS                 | Signed in, no prompt                                                                                                        |
| Discovery, Explore, category filter, event details | B     | PASS                 |                                                                                                                             |
| Razorpay payment, test mode                        | B     | PASS                 | ETG-IND-2026-000176, "Paid Rs 468.18", ticket TKT-A3566B4ECD30, Confirmed                                                   |
| Razorpay closed without paying                     | B     | PASS                 | "Payment not completed", seats still held                                                                                   |
| Unpaid hold shows "Total", not "Paid" (D1)         | B     | PASS                 | "Total Rs 926.16" and the new release wording                                                                               |
| Tickets list row for an unpaid hold (D2)           | B     | PASS                 | No "0 tickets"                                                                                                              |
| Release an unpaid hold                             | B     | PASS                 | Booking "Cancelled", shows Total                                                                                            |
| Stripe payment, sandbox, card 4242                 | B     | PASS, with defect D6 | ETG-USA-2026-000047, "Paid $5.60", TKT-412E10405DE5. After paying, the tab shows a web page instead of returning to the app |
| Stripe reopened before paying                      | B     | PASS                 | Same Checkout Session reused, no second order                                                                               |
| Stripe tab closed without paying                   | B     | PASS                 | "Payment not completed"                                                                                                     |
| Ticket QR pass                                     | B     | PASS                 | Server-made QR, ticket serial, "Valid"                                                                                      |
| Offline: airplane mode and cold start              | B     | PASS                 | "You are offline. Showing what is saved on this phone." The saved QR opens                                                  |
| Reconnect                                          | B     | PASS                 | Banner clears, data refreshes                                                                                               |
| Seat map for a stage event                         | B     | PASS, with defect D7 | Label reads "Screen"                                                                                                        |

The vc11 emulator results (Android 14 and Android 16: registration, login, logout, account
deletion, free booking, free cancellation, Android 16 edge-to-edge and Back) carry over. The
app code changed only in the 716 and 717 files.

## 4. Defects

| ID  | Severity | Defect                                                                                                                                                                                    | Status                                                                                                                                          |
| --- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Medium   | An unpaid or released hold showed "Paid"; releasing promised "You have not been charged"                                                                                                  | **Fixed in vc12** (PR 716), checked on the phone                                                                                                |
| D2  | Low      | Tickets list row said "0 tickets" for an unpaid hold                                                                                                                                      | **Fixed in vc12** (PR 716), checked on the phone                                                                                                |
| D3  | Medium   | Discount code field hidden by the keyboard on Android 15 and later                                                                                                                        | **Fixed in vc12** (PR 717), checked on the phone. Android 15/16 phones still need checking (section 5)                                          |
| D5  | Medium   | With no city chosen, Home is scoped to the visitor's country. A US visitor is told "No events are on sale yet" while Hyderabad has events. A reviewer may think the app is empty          | Fixed in **PR 719** (open, CI green). Home now says "Nothing on sale in the US yet. Try another city from the button at the top." Ships in vc13 |
| D6  | Medium   | After a Stripe payment the Custom Tab shows "This booking is not open in this browser" instead of returning to the app. The buyer must close the tab; the app then shows the paid booking | Open, see below                                                                                                                                 |
| D7  | Low      | The seat map says "Screen" for theatre and concert layouts                                                                                                                                | Fixed in **PR 720** (open). Ships in vc13                                                                                                       |
| D8  | Low      | The Stripe page names the item "ETicketsGo booking" plus the internal booking id instead of the event (server, `stripe-payment.provider.ts`)                                              | Open; server-only, no app build needed                                                                                                          |

**D6 cause and fix.** The app-return path was built for the iOS app only. The API accepts
`returnTo: 'app'` on `POST /bookings/:id/pay` and then adds `via=app` to the Stripe return
URL, but only when `APP_CHECKOUT_RETURN_ENABLED=true`. The web return page then hands off
to an allowlisted app scheme (`etgnative`, `etgnative-qa`, `etgnative-mock`). The Android
app sends `{}` (so no `returnTo`), uses the `etickets` scheme, and has no
`checkout/return` route. The fix:

1. App (vc13): send `{ returnTo: 'app' }` when paying with Stripe, and add a
   `checkout/return` and `checkout/cancel` route that re-reads the booking.
2. customer-web: add `etickets` to `APP_SCHEMES` in `lib/app-return.ts`, and set
   `APP_RETURN_SCHEME` per environment.
3. API: set `APP_CHECKOUT_RETURN_ENABLED=true`. Test on QA first; production only with your
   approval.

Payment is never affected: the booking is paid and confirmed either way. Only the hand-back
is wrong.

None of D5-D8 blocks Internal testing. D5 and D6 should be fixed before production.

## 5. Still to test on a physical phone in Internal testing

1. Install from the Play opt-in link (Play-signed build). First launch. No Play Protect warning.
2. App Links, after `ANDROID_APP_LINKS` is set: a `www.eticketsgo.com/events/...` link opens
   the app.
3. Phone sign-in with an SMS code. This needs the production SMS route for the number's
   country.
4. One real low-value Razorpay payment in production, only with your approval.
5. An Android 15 or 16 phone (edge-to-edge keyboard, D3), a 720 px-wide phone, a large font
   size, and TalkBack.
6. Account deletion and registration in production, using a throwaway account.

## 6. Security review summary

- **Secrets.** None in the bundle. The upload key stays on EAS. There are no credentials in
  this package; the reviewer password goes only into Play Console.
- **Transport.** HTTPS only. The API URL is fixed at build time. No cleartext traffic.
- **Tokens.** Stored in expo-secure-store (Android Keystore) and excluded from backup. Sign-out
  and account deletion clear them and the offline ticket cache.
- **Payments.** The app never handles card data: Razorpay uses its own SDK screens and Stripe
  uses its hosted page. The booking state always comes from the server. Duplicate orders are
  prevented on the server, and reopening Stripe reuses the same session (seen on the phone).
- **Permissions.** Minimal and unchanged from vc11. No location, camera, storage, contacts or
  SMS.
- **No reviewer bypass.** No test OTP, no hard-coded account, no environment switch.
