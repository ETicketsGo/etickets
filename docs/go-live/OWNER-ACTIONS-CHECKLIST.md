# Owner actions checklist

Everything here needs the owner's own accounts. The code side is done or in review. Tick each
item and tell the engineer, who then does the follow-up listed under "Then".

Order of value: 1 (outages), 2 (push), 3 (errors), 5 (Play) first; then the rest.

---

## 1. Railway spending alert (stops the usage-limit outages) - 5 min

Production went fully offline twice (2026-10-25, 2026-11-29) because the workspace hit its
usage limit and nobody was warned.

1. Open https://railway.com/workspace/usage (Workspace > Usage).
2. Under "Usage limits":
   - set **Custom email alert** at about 60-70% of what you are willing to spend per month;
   - set the **Hard limit** well above a normal month (at least 2x last month's bill). The hard
     limit shuts every service down when reached, so it must never be the first warning.
3. Check the payment card on file is valid (https://railway.com/workspace/billing).

Then: nothing. Note the amounts in the launch tracker (OPS-05).

## 2. Push notifications - Firebase (Android) and APNs (iOS) - 20 min

Full detail: `apps/customer-mobile/docs/NOTIFICATIONS.md`.

**Firebase (free):**

1. https://console.firebase.google.com > Add project > name "ETicketsGo" (Google Analytics: off).
2. Project overview > Add app > Android, three times, with these package names:
   - `com.eticketsgo.customer` (Play / production)
   - `com.eticketsgo.customer.preview` (QA and UAT test builds)
   - `com.eticketsgo.customer.dev` (development)
3. Download `google-services.json` after adding the third app (it then contains all three).
4. Project settings > Service accounts > **Generate new private key** (a JSON file).
5. On your PC, in `apps/customer-mobile`:
   - `npx eas-cli credentials` > Android > `production` > Google Service Account >
     **Push Notifications (FCM V1)** > upload the key from step 4. Repeat for the `preview`
     profile if asked (same key).
   - `npx eas-cli env:create --name GOOGLE_SERVICES_JSON --type file --value <path to google-services.json> --environment production --environment preview --environment development --visibility secret`
6. Keep both files out of the repo and out of Railway.

**APNs (iOS, after Apple enrollment, section 6):**

1. https://developer.apple.com/account/resources/authkeys/list > **+** > name "ETicketsGo push",
   tick **Apple Push Notifications service (APNs)** > Continue > Register > Download the `.p8`
   (only downloadable once). Note the **Key ID** and your **Team ID** (top right).
2. https://developer.apple.com/account/resources/identifiers/list > `com.eticketsgo.customer` >
   tick **Push Notifications** > Save.
3. `npx eas-cli credentials` > iOS > production > Push Notifications > upload the `.p8`.

Then: engineer switches QA to real push (`PUSH_PROVIDER=expo`), builds the QA app, tests every
notification type on the moto, rebuilds Android vc17 with Firebase, and asks before production.

## 3. Sentry error reporting - 15 min, free plan

Detail and exact variable names: `docs/go-live/SENTRY.md`.

1. https://sentry.io/signup/ > organization "eticketsgo" > the free Developer plan.
2. Create projects: `api` and `worker` (Node.js), `customer-web`, `organizer-web`, `admin-web`
   (Next.js), `customer-mobile` (React Native).
3. Copy each project's DSN (Project settings > Client Keys (DSN)). A DSN is not a password, but
   keep it out of the public repo anyway.
4. Send the six DSNs to the engineer through the token file, not chat.

Then: engineer sets them on QA, checks a test error arrives in each project, then asks before
setting PROD.

## 4. External uptime monitoring - 10 min, free

1. https://uptimerobot.com/signUp (free: 50 monitors, 5-minute checks, phone app alerts).
2. Add HTTP(s) monitors:
   - `https://www.eticketsgo.com`
   - `https://api.eticketsgo.com/api/health` (keyword `ok` if offered)
   - `https://organizer.eticketsgo.com`
   - `https://admin.eticketsgo.com` (status 200 or 302 is fine)
3. Install the UptimeRobot phone app and turn on push alerts; add SMS/voice if you want louder.
4. Optional: a public status page at status.eticketsgo.com.

Then: engineer retires nothing (the GitHub Actions check stays as a backup) and marks OPS-04 done.

## 5. Google Play - before the vc17 upload

1. https://play.google.com/console > ETicketsGo > **Policy and programs > App content**: all
   declarations complete (privacy policy, data safety, ads: none, content rating, target
   audience 18+, news: no, government: no, financial features: none).
2. **Data safety**: add "Device or other IDs - push token, used for app functionality" once
   push is on (draft text in `store-listing/play-1.0.0/02-DATA-SAFETY.md`).
3. Developer account identity / organization verification: complete if Play still shows it.
4. Upload vc17 only after the engineer reports the final build and you approve.

## 6. Apple Developer and App Store Connect (iOS)

Plan: iOS ships from the same Expo app (`docs/go-live/MOBILE-APP-STRATEGY.md`).

1. Enroll: https://developer.apple.com/programs/enroll/ as an **Organization** (DeepTrics LLC),
   USD 99/year. Needs a D-U-N-S number (free, https://developer.apple.com/enroll/duns-lookup/).
2. Identifiers: register App ID `com.eticketsgo.customer` with **Associated Domains** and
   **Push Notifications** ticked.
3. https://appstoreconnect.apple.com > My Apps > **+** New App > iOS, name "ETicketsGo", bundle
   id above, SKU `eticketsgo-ios`.
4. Send the engineer your **Team ID**; it becomes `APPLE_APP_IDS=<TEAMID>.com.eticketsgo.customer`
   on customer-web so payment returns and shared links open the app.
5. APNs key: section 2.
6. Testing needs one iPhone with TestFlight installed.

Then: engineer runs the iOS cloud build, TestFlight checks from the strategy doc, and asks
before submission.

## 7. Payments: dispute webhooks - 5 min

Runbook: `docs/runbooks/DISPUTES.md`.

1. Stripe: https://dashboard.stripe.com/webhooks > production endpoint > make sure
   `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed` are selected.
2. Razorpay: https://dashboard.razorpay.com/app/webhooks > production webhook > make sure
   `payment.dispute.created`, `payment.dispute.won`, `payment.dispute.lost` are selected.

## 8. Tax and compliance - decisions, not settings

Nothing here is changed by the engineer without your written approval.

| Item                      | What is needed                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| India GST (P0, I18N-05)   | Accountant's answer: register/charge GST on tickets and on our fees, rate per band. Activating raises India prices about 18%.                   |
| US sales tax (I18N-06)    | Accountant's answer per state where events are sold (admission tax / marketplace facilitator rules).                                            |
| India grievance officer   | Name, email and address of a grievance officer for the India site (IT Rules 2021, DPDP Act). Engineer adds it to the contact and privacy pages. |
| Counsel review (internal) | The US all-in pricing counsel document stays internal; no external send.                                                                        |

## 9. Admin console protection (SEC-01)

Today the admin console is protected by sign-in, two-step (MFA) codes and rate limits. The extra
Cloudflare Access gate (PR #600) is built but off because DNS is not on Cloudflare.

Recommended, light-touch:

1. Move the `eticketsgo.com` DNS to Cloudflare (free plan): https://dash.cloudflare.com > Add a
   domain > follow the nameserver change at your registrar. Copy every existing record first.
2. Zero Trust > Access > Applications > self-hosted `admin.eticketsgo.com`, policy "Emails:
   your address", login by one-time PIN. One extra email code per browser per month; nothing
   else changes for you.

If you prefer not to move DNS, keep the current protection: it is acceptable for one admin.

## 10. Live checks only you can do

- A signed-in walk of production (admin, organizer, customer) - 20 min.
- Send yourself an admin direct email in production (proves the feature live).
- One real US card sale and refund in production (needs your approval as a live transaction).
- One door-scan test with a real phone at a real event.

## 11. Apple Wallet and Google Wallet tickets (TKT-04, TKT-05)

The code is finished and signs real passes. Each wallet button appears for customers only once
ALL of its values are set; until then nothing is shown. Give the values to the engineer (or set
them in the secret store); never paste a private key into chat or git.

**Apple Wallet** (needs the Apple Developer account from section 6)

1. https://developer.apple.com/account > Certificates, IDs & Profiles > Identifiers > **+** >
   **Pass Type IDs**. Register `pass.com.eticketsgo.ticket`.
2. Open that Pass Type ID > **Create Certificate**. Upload a CSR made on your Mac (Keychain Access
   > Certificate Assistant > Request a Certificate from a Certificate Authority), download the
   > `.cer`, then export the certificate and its private key from Keychain as a `.p12`.
3. Download **Apple Worldwide Developer Relations - G4** (WWDR) from
   https://www.apple.com/certificateauthority/ .
4. Values: `APPLE_PASS_TYPE_ID`, `APPLE_TEAM_ID` (your Team ID), `APPLE_PASS_CERT_PEM`,
   `APPLE_PASS_KEY_PEM`, `APPLE_PASS_KEY_PASSPHRASE` (only if the key is protected),
   `APPLE_WWDR_CERT_PEM`. The engineer converts the `.p12` and `.cer` files to PEM.

**Google Wallet**

1. https://pay.google.com/business/console > Google Wallet API > create the **issuer account**;
   note the Issuer ID.
2. Google Cloud console: enable the **Google Wallet API**, then IAM > Service Accounts > create one
   and add a JSON key (keep the file private).
3. Back in the Wallet console > Users > invite the service account email with access to the issuer.
4. Values: `GOOGLE_WALLET_ISSUER_ID`, `GOOGLE_WALLET_SERVICE_ACCOUNT_EMAIL`,
   `GOOGLE_WALLET_PRIVATE_KEY` (the `private_key` field of the JSON key).
5. Google starts the account in demo mode (only test users can save). Ask for production access
   in the Wallet console before launch, and send Google's brand-rules review the button artwork.

Then the engineer sets the values on the API service and checks one ticket per wallet on a real
iPhone and a real Android phone. Official "Add to Apple Wallet" / "Save to Google Wallet" badge
artwork is not in the repo yet; the buttons are plain text until you supply approved artwork.
