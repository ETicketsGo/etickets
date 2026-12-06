# Google Play Console: step-by-step submission guide

For the owner of the DeepTrics LLC Play developer account. Each step says what to click and
which file in this package to use. Nothing here has been done yet: uploads, declarations and
review submission need your approval and your Play Console sign-in.

Before starting, verify the bundle (Git Bash or any shell with sha256sum):

```
cd "Documents/ETicketsGo-Releases/android-1.0.0-vc15"
sha256sum -c SHA256SUMS        # every line must say OK
```

## Step 1: Account checks (once)

1. Play Console > **Settings > Developer account > Account details**: the organization is
   **DeepTrics LLC**, identity verification is complete, and the developer email is
   `support@eticketsgo.com` (or your choice). The developer name and address shown here
   are what the store listing shows publicly.
2. **Android developer verification** (Google's 2026 programme): for apps distributed through
   Play, a verified Play Console identity meets the requirement, and creating the app
   registers its package name. Nothing extra is needed unless you also distribute the APK
   outside Play.
3. **Users and permissions**: invite anyone else who needs access with the least role they
   need. Production releases stay with you.
4. The 12-tester / 14-day closed-testing rule is written for **personal** accounts created
   after 13 Nov 2023. Google does not say explicitly that organization accounts are exempt.
   If Console shows a "closed testing required" banner, follow it (see Step 8).

## Step 2: Create the app

**Home > Create app**:

- App name `ETicketsGo`; default language **English (United States)**; **App**; **Free**.
- Tick the Developer Program Policies and US export laws declarations.
- The package name is fixed by the first upload: `com.eticketsgo.customer`.

## Step 3: First upload to Internal testing (no Google review)

> **Status 2026-12-06.** The app exists and vc14 is already in Internal testing (Play App
> Signing on). For vc15, do only items 1, 3, 4 and 6 below (a new release on the same
> Internal testing track; the testers list stays). Then **ask every tester to update** in the
> Play Store app: Play does not update a tester's phone at once, and some phones never update
> automatically. App Links (Step 4) must wait until no tester is left on vc14.

1. **Test and release > Testing > Internal testing > Create new release**.
2. **App signing**: choose **"Use Google-generated key"** (Play App Signing). Our EAS key
   becomes the upload key (SHA-256 `86:D8:AE:...:E3:2A`).
3. Upload `eticketsgo-1.0.0-vc15.aab`. Play should show version **1.0.0 (15)**, target SDK
   **36**, and no 16 KB page-size warning in **App bundle explorer**.
4. Release name `1.0.0 (15)`; release notes from `docs/05-RELEASE-NOTES.md`.
5. **Testers**: create an email list (yourself and the team), save, and copy the **opt-in
   link**.
6. Review release > **Start rollout to Internal testing**. Play may first ask for the
   minimum App content (Step 5: privacy policy, app access, ads, content rating, target
   audience, data safety). Answer it from this package.
7. On a physical Android phone: open the opt-in link, accept, install from Play, then run
   the internal-testing checks in `06-QA-SECURITY-CERTIFICATION.md` section 5.

## Step 4: App Links fingerprint (after the first upload)

Full detail, including which certificate NOT to use and how to roll back: `10-ANDROID-APP-LINKS.md`.

**Do this only after every tester phone runs vc15** (`10-ANDROID-APP-LINKS.md`, section 4).
vc14 claims the website's `/booking` pages, so turning App Links on while a phone still has
vc14 sends that buyer's guest ticket email link into the app, which cannot show it.

1. **Test and release > Setup > App integrity > App signing**: confirm the **App signing key
   certificate SHA-256** is
   `73:9F:24:48:2A:E8:07:1B:D5:BD:88:C4:83:91:7D:5E:BB:C2:72:89:45:10:55:E2:90:FB:F0:F0:97:67:B3:94`
   (read from the Play-installed vc14 on the moto g31 on 2026-12-05).
2. With your approval for a production change, set on the production `customer-web`
   service: `ANDROID_APP_LINKS=com.eticketsgo.customer:<that SHA-256>`.
3. Check that `https://www.eticketsgo.com/.well-known/assetlinks.json` returns it (it is 404
   today). On a phone with the Play build:
   `adb shell pm verify-app-links --re-verify com.eticketsgo.customer`, then
   `adb shell pm get-app-links com.eticketsgo.customer` shows `www.eticketsgo.com: verified`.

## Step 5: App content (Policy > App content)

Use `docs/03-APP-CONTENT-DECLARATIONS.md` and `docs/02-DATA-SAFETY.md`:

| Section                            | Source                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------- |
| Privacy policy                     | `https://www.eticketsgo.com/privacy`                                       |
| App access                         | `docs/04-REVIEWER-ACCESS.md` (fill in the reviewer account and free event) |
| Ads                                | No ads                                                                     |
| Content rating                     | IARC questionnaire answers in `03`                                         |
| Target audience                    | 18 and over                                                                |
| News / Government / Health / COVID | No / No / no health features / not applicable                              |
| Financial features                 | "My app doesn't provide any financial features" (your decision)            |
| Data safety                        | `02`                                                                       |
| Advertising ID                     | No                                                                         |
| Account deletion                   | Yes + `https://www.eticketsgo.com/delete-account`                          |

## Step 6: Main store listing (Grow users > Store presence > Main store listing)

Use `docs/01-STORE-LISTING.md` for the text and `store-assets/` for:

- App icon: `store-assets/app-icon-512.png`
- Feature graphic: `store-assets/feature-graphic-1024x500.png`
- Phone screenshots: the 8 files in `store-assets/phone-screenshots/`, in name order
- Tablet screenshots: leave empty

Then **Store settings**: category **Events**, tags, contact email `support@eticketsgo.com`,
website `https://www.eticketsgo.com`.

## Step 7: Countries and pricing

**Test and release > Production > Countries / regions**: add **India** and **United States**
only. Do not add other countries: the app has no catalogue or payment route there. The app
stays free; there are no in-app products.

## Step 8: Before sending for production review

Do not start until every item in `08-RELEASE-CHECKLIST.md` section B is done. In short:

1. Real events published on production, at least one of them free, in a city named in the
   reviewer instructions.
2. The reviewer account exists on production and is entered under App access.
3. The vc15 bundle (or a later one) tested in Internal testing on a physical phone, and
   the production settings in `12-PRODUCTION-RUNBOOK.md` applied.
4. App Links fingerprint set (Step 4).

Then **Production > Create new release** > add the tested bundle (vc15, or later) from the library > release
notes > **staged rollout 10%** > Send for review. Google's review of a new app can take
several days. If Console requires a closed test first, run it with the team and a few
organizers for 14 days, then return here.

## Step 9: After approval

- Raise the rollout 10% > 50% > 100% over a few days while watching crash and payment
  errors (Play Console > Quality > Android vitals; API payment metrics).
- To stop a bad release: Production > Halt rollout. A fix needs a higher versionCode.
