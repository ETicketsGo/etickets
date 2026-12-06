# Final release checklist: ETicketsGo Android 1.0.0

DONE = proven, with the evidence named. OWNER = needs your Play Console access, a business
decision or approval for a production change. OPEN = engineering work not done yet.

## A. Internal testing (vc14)

| #   | Item                                                           | Status                        | Evidence / action                                                                                             |
| --- | -------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------- |
| A1  | PRs 719-727 merged; CI green on main                           | DONE                          | main 4f606ad3; CI run 47602211976 and Mobile CI 47602198483 success                                           |
| A2  | Signed AAB from that commit                                    | DONE                          | vc14, EAS 94d06d05                                                                                            |
| A3  | Package, version, SDK levels                                   | DONE                          | com.eticketsgo.customer, 1.0.0 (14), min 24 / target 36 / compile 36                                          |
| A4  | Same upload key as before                                      | DONE                          | SHA-256 86:D8:AE:...:E3:2A, jar verified                                                                      |
| A5  | 16 KB page size                                                | DONE                          | PAGE_ALIGNMENT_16K; all 64-bit .so LOAD >= 16 KB; zipalign -P 16 OK                                           |
| A6  | Production config only; no test endpoints, keys, debug screens | DONE                          | Embedded config and bundle scan; manifest identical to vc13 except versionCode                                |
| A7  | QA certification of the same commit (website + API + app)      | DONE, except Razorpay payment | `06`, section 3. Stripe return certified end to end; Razorpay payment not completed (Razorpay's contact step) |
| A8  | Production build against the production API                    | DONE (emulator)               | Home, D11 links, quote Rs 253.98 unchanged                                                                    |
| A9  | Physical phone with vc14                                       | OPEN                          | No phone connected. `06`, section 6                                                                           |
| A10 | Store images licensed; screenshots current                     | DONE                          | Retaken for vc13; vc14 changes no screen. `09-IMAGE-LICENSING.md`                                             |
| A11 | Durable copy and checksums                                     | DONE                          | Release folder; `sha256sum -c SHA256SUMS`                                                                     |
| A12 | Play organization account (DeepTrics LLC) verified             | OWNER                         | Confirm verification is complete                                                                              |
| A13 | Create the app; Play App Signing (Google-generated key)        | OWNER                         | Guide steps 2-3                                                                                               |
| A14 | Upload vc14 to Internal testing; add testers                   | OWNER                         | Guide step 3. vc11-vc13 need not be uploaded                                                                  |
| A15 | Install from Play on a phone; run `06` section 6               | OWNER + engineering           | Needs the opt-in link                                                                                         |

## B. Production submission

| #   | Item                                                                                                               | Status                       | Evidence / action                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| B1  | PR 719 (empty Home names the country) and PR 720 (stage label) reviewed and merged                                 | DONE                         | Merged 2026-12-05 with PR 721 (main 1bb7eb61, CI green)                                                                                 |
| B2  | D6 fixed: Stripe returns to the Android app                                                                        | OWNER (production change)    | Certified on QA 2026-12-06 (main 4f606ad3); app part in vc14. Production website, API and setting: `12-PRODUCTION-RUNBOOK.md`           |
| B3  | Build from main after B2; certify (now vc14)                                                                       | DONE, except A9 and Razorpay | vc14 built and checked (`06`). Physical phone and a Razorpay payment on QA still open                                                   |
| B4  | Real events on production a reviewer can open, ideally one free event                                              | OWNER                        | Today: one paid event (Crochet Social, Hyderabad, 20 Dec). Nothing in the US, nothing free                                              |
| B5  | Reviewer account on production, entered under App access                                                           | OWNER                        | `04-REVIEWER-ACCESS.md`                                                                                                                 |
| B6  | App content: Data safety, IARC, target audience 18+, ads, financial features, health, government, account deletion | OWNER                        | `02`, `03`                                                                                                                              |
| B7  | Store listing text, icon, feature graphic, 8 screenshots                                                           | OWNER (approve)              | `01`, `store-assets/`. Screenshots show QA demo events labelled "Sample event"; retake on production when real events exist             |
| B8  | Countries: India and United States                                                                                 | OWNER                        | Confirm both markets are ready for paid sales                                                                                           |
| B9  | App Links: app-signing SHA-256 in `ANDROID_APP_LINKS` on production customer-web                                   | OWNER (production change)    | `/.well-known/assetlinks.json` returns 404 today. `10-ANDROID-APP-LINKS.md`, guide step 4                                               |
| B10 | Phone sign-in SMS route in production                                                                              | OWNER                        | Email sign-in works without it. Phone sign-in needs an SMS provider per country (MSG91 with DLT for +91)                                |
| B11 | US paid checkout                                                                                                   | OWNER                        | Proven in the app on QA (Stripe sandbox). Production needs a Stripe-ready US organizer with a published event; D6 should be fixed first |
| B12 | India paid checkout in production                                                                                  | OWNER                        | One real low-value Razorpay payment, only with your approval                                                                            |
| B13 | Legal: entity statements and India grievance officer                                                               | OWNER / counsel              | /privacy, /terms, /refunds, /delete-account and /contact are live; no grievance officer is named. `03`, last section                    |
| B14 | Staged rollout plan (10% start) and halt criteria                                                                  | OWNER                        | Guide step 9                                                                                                                            |

## C. Not needed for 1.0.0 (decided off; each needs a new build and a Data safety update first)

- Push notifications (Firebase), crash reporting (Sentry), Play Integrity enforcement.
- Tablet screenshots and tablet certification.
