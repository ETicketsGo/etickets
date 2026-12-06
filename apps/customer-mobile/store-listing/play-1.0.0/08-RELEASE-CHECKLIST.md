# Final release checklist: ETicketsGo Android 1.0.0

DONE = proven, with the evidence named. OWNER = needs your Play Console access, a business
decision or approval for a production change. OPEN = engineering work not done yet.

## A. Internal testing (vc13)

| #   | Item                                                           | Status              | Evidence / action                                                                                           |
| --- | -------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------- |
| A1  | PRs 719-724 merged; CI green on main                           | DONE                | main 333552cb; CI run 47586539611 and Mobile CI 47586015791 success                                         |
| A2  | Signed AAB from that commit                                    | DONE                | vc13, EAS e73abd68                                                                                          |
| A3  | Package, version, SDK levels                                   | DONE                | com.eticketsgo.customer, 1.0.0 (13), min 24 / target 36 / compile 36                                        |
| A4  | Same upload key as before                                      | DONE                | SHA-256 86:D8:AE:...:E3:2A, jar verified                                                                    |
| A5  | 16 KB page size                                                | DONE                | PAGE_ALIGNMENT_16K; all 64-bit .so LOAD >= 16 KB; zipalign -P 16 OK                                         |
| A6  | Production config only; no test endpoints, keys, debug screens | DONE                | Embedded config and bundle scan; manifest identical to vc12 except versionCode                              |
| A7  | Functional run (QA build, same commit)                         | DONE (emulators)    | `06`, section 3: Razorpay and Stripe test payments, refund, free booking + cancel, hold release, offline QR |
| A8  | Production build against the production API                    | DONE (emulators)    | Android 15 and 16: Home (D5 fix), Hyderabad event to checkout, keyboard (D3)                                |
| A9  | Physical phone with vc13                                       | OPEN                | Not run (moto g31 not connected). `06`, section 6                                                           |
| A10 | Stripe return on QA end to end (website + API)                 | BLOCKED (QA token)  | App half certified with PR 723 builds; website and API need a QA deploy                                     |
| A11 | Store images licensed; screenshots retaken for vc13            | DONE                | `09-IMAGE-LICENSING.md`; same events and photos                                                             |
| A12 | Durable copy and checksums                                     | DONE                | Release folder; `sha256sum -c SHA256SUMS`                                                                   |
| A13 | Play organization account (DeepTrics LLC) verified             | OWNER               | Confirm verification is complete                                                                            |
| A14 | Create the app; Play App Signing (Google-generated key)        | OWNER               | Guide steps 2-3                                                                                             |
| A15 | Upload vc13 to Internal testing; add testers                   | OWNER               | Guide step 3. vc11 and vc12 need not be uploaded                                                            |
| A16 | Install from Play on a phone; run `06` section 6               | OWNER + engineering | Needs the opt-in link                                                                                       |

## B. Production submission

| #   | Item                                                                                                               | Status                    | Evidence / action                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| B1  | PR 719 (empty Home names the country) and PR 720 (stage label) reviewed and merged                                 | DONE                      | Merged 2026-12-05 with PR 721 (main 1bb7eb61, CI green)                                                                                 |
| B2  | D6 fixed: Stripe returns to the Android app                                                                        | OWNER (production change) | PRs 722 and 723 MERGED (main 333552cb); app part is in vc13. Website, API and settings: `12-PRODUCTION-RUNBOOK.md`                      |
| B3  | Build vc13 from main after B2; certify like vc12                                                                   | DONE, except A9 and A10   | vc13 built and checked (`06`). Physical phone and QA integration still open                                                             |
| B4  | Real events on production a reviewer can open, ideally one free event                                              | OWNER                     | Today: one paid event (Crochet Social, Hyderabad, 20 Dec). Nothing in the US, nothing free                                              |
| B5  | Reviewer account on production, entered under App access                                                           | OWNER                     | `04-REVIEWER-ACCESS.md`                                                                                                                 |
| B6  | App content: Data safety, IARC, target audience 18+, ads, financial features, health, government, account deletion | OWNER                     | `02`, `03`                                                                                                                              |
| B7  | Store listing text, icon, feature graphic, 8 screenshots                                                           | OWNER (approve)           | `01`, `store-assets/`. Screenshots show QA demo events labelled "Sample event"; retake on production when real events exist             |
| B8  | Countries: India and United States                                                                                 | OWNER                     | Confirm both markets are ready for paid sales                                                                                           |
| B9  | App Links: app-signing SHA-256 in `ANDROID_APP_LINKS` on production customer-web                                   | OWNER (production change) | `/.well-known/assetlinks.json` returns 404 today. `10-ANDROID-APP-LINKS.md`, guide step 4                                               |
| B10 | Phone sign-in SMS route in production                                                                              | OWNER                     | Email sign-in works without it. Phone sign-in needs an SMS provider per country (MSG91 with DLT for +91)                                |
| B11 | US paid checkout                                                                                                   | OWNER                     | Proven in the app on QA (Stripe sandbox). Production needs a Stripe-ready US organizer with a published event; D6 should be fixed first |
| B12 | India paid checkout in production                                                                                  | OWNER                     | One real low-value Razorpay payment, only with your approval                                                                            |
| B13 | Legal: entity statements and India grievance officer                                                               | OWNER / counsel           | /privacy, /terms, /refunds, /delete-account and /contact are live; no grievance officer is named. `03`, last section                    |
| B14 | Staged rollout plan (10% start) and halt criteria                                                                  | OWNER                     | Guide step 9                                                                                                                            |

## C. Not needed for 1.0.0 (decided off; each needs a new build and a Data safety update first)

- Push notifications (Firebase), crash reporting (Sentry), Play Integrity enforcement.
- Tablet screenshots and tablet certification.
