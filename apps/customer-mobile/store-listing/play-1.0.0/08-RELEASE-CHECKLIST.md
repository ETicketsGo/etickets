# Final release checklist: ETicketsGo Android 1.0.0

DONE = proven, with the evidence named. OWNER = needs your Play Console access, a business
decision or approval for a production change. OPEN = engineering work not done yet.

## A. Internal testing (vc15)

| #   | Item                                                           | Status                        | Evidence / action                                                                                                    |
| --- | -------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| A1  | PRs 719-730 merged; CI green on main                           | DONE                          | main ec8afc97; Mobile CI 47626035511 and CI 47626555918 success                                                      |
| A2  | Signed AAB from that commit                                    | DONE                          | vc15, EAS 2224e76e                                                                                                   |
| A3  | Package, version, SDK levels                                   | DONE                          | com.eticketsgo.customer, 1.0.0 (15), min 24 / target 36 / compile 36                                                 |
| A4  | Same upload key as before                                      | DONE                          | SHA-256 86:D8:AE:...:E3:2A, jar verified                                                                             |
| A5  | 16 KB page size                                                | DONE                          | PAGE_ALIGNMENT_16K; all 64-bit .so LOAD >= 16 KB; zipalign -P 16 OK                                                  |
| A6  | Production config only; no test endpoints, keys, debug screens | DONE                          | Embedded config and bundle scan; manifest = vc14 + versionCode + App Links paths                                     |
| A7  | QA certification of the same commit (website + API + app)      | DONE, except Razorpay payment | `06`, sections 0 and 3. Stripe return certified end to end; Razorpay payment not completed (Razorpay's contact step) |
| A8  | Production build against the production API                    | DONE (emulator)               | vc15: Home hero on 3 screen sizes, link claims, guest link in browser                                                |
| A9  | Physical phone with vc15                                       | OPEN                          | vc14 passed on the moto g31 from Play (2026-12-05). vc15 after upload: `06`, section 6                               |
| A10 | Store images licensed; screenshots current                     | DONE                          | 01 retaken for vc15 (new hero); 02-08 unchanged. `09-IMAGE-LICENSING.md`                                             |
| A11 | Durable copy and checksums                                     | DONE                          | Release folder; `sha256sum -c SHA256SUMS`                                                                            |
| A12 | Play organization account (DeepTrics LLC) verified             | DONE                          | vc14 was published to Internal testing from it                                                                       |
| A13 | Create the app; Play App Signing (Google-generated key)        | DONE                          | App signing SHA-256 73:9F:24:...:B3:94 read from the Play install; owner to confirm in Console                       |
| A14 | Upload vc15 to Internal testing; every tester updates          | OWNER                         | Guide step 3. vc14 is there now; testers must update by hand (`10`, section 4)                                       |
| A15 | Install from Play on a phone; run `06` section 6               | OWNER + engineering           | Needs the opt-in link                                                                                                |

## B. Production submission

| #   | Item                                                                                                               | Status                       | Evidence / action                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| B1  | PR 719 (empty Home names the country) and PR 720 (stage label) reviewed and merged                                 | DONE                         | Merged 2026-12-05 with PR 721 (main 1bb7eb61, CI green)                                                                                                      |
| B2  | D6 fixed: Stripe returns to the Android app                                                                        | OWNER (production change)    | Certified on QA 2026-12-06 (main 4f606ad3; again with vc15 code); app part in vc14 and vc15. Production website, API and setting: `12-PRODUCTION-RUNBOOK.md` |
| B3  | Build from main after B2; certify (now vc15)                                                                       | DONE, except A9 and Razorpay | vc15 built and checked (`06`, section 0). Physical phone and a Razorpay payment on QA still open                                                             |
| B4  | Real events on production a reviewer can open, ideally one free event                                              | OWNER                        | Today: one paid event (Crochet Social, Hyderabad, 20 Dec). Nothing in the US, nothing free                                                                   |
| B5  | Reviewer account on production, entered under App access                                                           | OWNER                        | `04-REVIEWER-ACCESS.md`                                                                                                                                      |
| B6  | App content: Data safety, IARC, target audience 18+, ads, financial features, health, government, account deletion | OWNER                        | `02`, `03`                                                                                                                                                   |
| B7  | Store listing text, icon, feature graphic, 8 screenshots                                                           | OWNER (approve)              | `01`, `store-assets/`. Screenshots show QA demo events labelled "Sample event"; retake on production when real events exist                                  |
| B8  | Countries: India and United States                                                                                 | OWNER                        | Confirm both markets are ready for paid sales                                                                                                                |
| B9  | App Links: app-signing SHA-256 in `ANDROID_APP_LINKS` on production customer-web                                   | OWNER (production change)    | Only after no tester is on vc14. 404 today. Safe sequence: `10-ANDROID-APP-LINKS.md`, section 4                                                              |
| B10 | Phone sign-in SMS route in production                                                                              | OWNER                        | Email sign-in works without it. Phone sign-in needs an SMS provider per country (MSG91 with DLT for +91)                                                     |
| B11 | US paid checkout                                                                                                   | OWNER                        | Proven in the app on QA (Stripe sandbox). Production needs a Stripe-ready US organizer with a published event; D6 should be fixed first                      |
| B12 | India paid checkout in production                                                                                  | OWNER                        | One real low-value Razorpay payment, only with your approval                                                                                                 |
| B13 | Legal: entity statements and India grievance officer                                                               | OWNER / counsel              | /privacy, /terms, /refunds, /delete-account and /contact are live; no grievance officer is named. `03`, last section                                         |
| B14 | Staged rollout plan (10% start) and halt criteria                                                                  | OWNER                        | Guide step 9                                                                                                                                                 |

## C. Not needed for 1.0.0 (decided off; each needs a new build and a Data safety update first)

- Push notifications (Firebase), crash reporting (Sentry), Play Integrity enforcement.
- Tablet screenshots and tablet certification.
