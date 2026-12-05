# Final release checklist: ETicketsGo Android 1.0.0

DONE = proven, with the evidence named. OWNER = needs your Play Console access or a business
decision. BLOCKED = waits on something outside engineering.

## A. Internal testing (vc11)

| #   | Item                                                                     | Status              | Evidence / action                                                                        |
| --- | ------------------------------------------------------------------------ | ------------------- | ---------------------------------------------------------------------------------------- |
| A1  | Signed AAB from current main, CI green                                   | DONE                | vc11, EAS da8aeefb, main 9315c639; CI run 47512325129 success                            |
| A2  | Package, version, SDK levels                                             | DONE                | com.eticketsgo.customer, 1.0.0 (11), min 24 / target 36 / compile 36                     |
| A3  | Same upload key as before                                                | DONE                | SHA-256 86:D8:AE:...:E3:2A, jar verified                                                 |
| A4  | 16 KB page size                                                          | DONE                | PAGE_ALIGNMENT_16K; all 64-bit .so LOAD >= 16 KB; zipalign -P 16 OK                      |
| A5  | Production config only; no test endpoints, keys, debug screens           | DONE                | Embedded config and bundle scan, see BUILD-INFO.txt                                      |
| A6  | Permissions minimal; no sensitive-permission declarations needed         | DONE                | Release manifest                                                                         |
| A7  | Lint, typecheck, unit tests                                              | DONE                | tsc 0 errors; eslint 0 errors (2 warnings in a test); Jest 323/323                       |
| A8  | Functional run on emulator (QA build, same app code)                     | DONE                | `06-QA-SECURITY-CERTIFICATION.md` section 3                                              |
| A9  | Production build launches against production API                         | DONE                | Universal APK from the vc11 AAB on the emulator; empty state "No events are on sale yet" |
| A10 | Durable copy + checksums                                                 | DONE                | This folder; `sha256sum -c SHA256SUMS`                                                   |
| A11 | Play organization account (DeepTrics LLC) verified                       | OWNER               | You reported it created; confirm verification is complete                                |
| A12 | Create the app, Play App Signing (Google-generated key)                  | OWNER               | Guide step 2-3                                                                           |
| A13 | Upload vc11 to Internal testing, add testers                             | OWNER               | Guide step 3                                                                             |
| A14 | Install from Play on a physical phone and run section 5 of the QA report | OWNER + engineering | Needs the opt-in link                                                                    |

## B. Production submission (needs vc12)

| #   | Item                                                                                                               | Status                    | Evidence / action                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------ | ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| B1  | PR 716 (money wording) reviewed and merged                                                                         | OWNER                     | CI must be green; merge needs your approval                                                                      |
| B2  | Build vc12 from the merge commit, verify like vc11                                                                 | BLOCKED on B1             | Same EAS profile; next versionCode 12                                                                            |
| B3  | Real events published on production (at least one free)                                                            | OWNER / BLOCKED           | Production lists 0 public events (India and US, 2026-12-05)                                                      |
| B4  | Reviewer account on production, entered under App access                                                           | OWNER                     | `04-REVIEWER-ACCESS.md`                                                                                          |
| B5  | App content: Data safety, IARC, target audience 18+, ads, financial features, health, government, account deletion | OWNER                     | `02`, `03`                                                                                                       |
| B6  | Store listing text, icon, feature graphic, 8 screenshots                                                           | OWNER (approve)           | `01`, `store-assets/`. Screenshots are labelled QA demo content; retake on production when real events exist     |
| B7  | Countries: India and United States                                                                                 | OWNER                     | Confirm both markets are ready for paid sales; free events work in both                                          |
| B8  | App Links: app-signing SHA-256 in `ANDROID_APP_LINKS` on production customer-web                                   | OWNER (production change) | Guide step 4                                                                                                     |
| B9  | Internal testing passed on a physical phone with vc12                                                              | OWNER + engineering       | Includes one real Razorpay payment only with your approval                                                       |
| B10 | US paid checkout (Stripe) proven in the app                                                                        | BLOCKED                   | No Stripe-ready US organizer exists to test against; until proven, US launch is free events only or web checkout |
| B11 | India: phone sign-in SMS route in production                                                                       | OWNER                     | Email sign-in works without it; phone sign-in needs an SMS provider for +91 (MSG91 DLT)                          |
| B12 | Legal: entity statements and India grievance officer                                                               | OWNER / counsel           | `03`, last section                                                                                               |
| B13 | Staged rollout plan (10% start) and halt criteria                                                                  | OWNER                     | Guide step 9                                                                                                     |

## C. Not needed for 1.0.0 (decided off; each needs a new build and a Data safety update first)

- Push notifications (Firebase), crash reporting (Sentry), Play Integrity enforcement.
- Tablet screenshots and tablet certification.
