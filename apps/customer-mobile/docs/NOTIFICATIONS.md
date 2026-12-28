# Push notifications

## Status: code complete, waiting on owner credentials

Everything in the app and the API is built and tested. Nothing is delivered yet because no
Firebase / APNs credential exists. QA and PROD both run `PUSH_PROVIDER=log`, so the API only
logs what it would send. Until you finish the checklist below, builds ship with push OFF
(`env.pushEnabled` is false when the build has no `GOOGLE_SERVICES_JSON`), so the app never
asks for a permission it cannot honour.

## How it works

1. App (Android build with `google-services.json`): after sign-in, if notification permission
   is already granted, it gets an Expo push token and posts it to `POST /users/me/devices`. The
   first confirmed booking is the one moment it asks for permission, once, never again.
   (`src/services/push-registration.ts`, `src/services/notifications.ts`)
2. The API stores one `UserDevice` row per token (unique on token). A token that appears under
   another account is reassigned to it, so a shared phone never keeps the last person's updates.
3. A notification goes through the normal queue (outbox, then worker). The push channel looks up
   all the recipient's devices (not `denied`, not `disabled`) and the Expo transport sends to
   all of them, 100 per request. A push failure only fails that one delivery row, never the
   booking, payment or refund that queued it.
4. A tap opens the right screen (`src/hooks/use-push-taps.ts`): warm via the response listener,
   cold start via `getLastNotificationResponseAsync`. The tap goes through the same link checks
   as any `etickets://` link, so a booking opened while signed out waits for sign-in.

### What each push opens

| Notification                                                               | Opens                 |
| -------------------------------------------------------------------------- | --------------------- |
| Booking confirmed, event reminder, show rescheduled, show cancelled        | `booking/<bookingId>` |
| Refund requested / completed, late payment update, booking cancelled       | `booking/<bookingId>` |
| "How was it?" (signed-in buyers, email also sent, same opt-out and dedupe) | `event/<eventSlug>`   |
| Anything else                                                              | the app, no deep link |

Organizer-facing types that policy allows on push carry no route and just open the app.

### Rules the code enforces

- Lock-screen text is the subject plus a fixed sentence per type
  (`apps/api/src/notifications/channels/transports/push-content.ts`). Never the email body, so
  never a booking reference, seat number, `qrToken`, guest link, rating link or payment detail.
- `data` sent to the device is an allow-list: `type`, `bookingId`, `eventId`, `eventSlug`,
  `path`. The payload is never copied across.
- Per-user, per-type, per-channel opt-outs (`NotificationPreference`) remove push; email stays
  where policy guarantees it. A feedback push is gated by the same opt-out, unsubscribe and
  "already reviewed" checks as the feedback email and shares its intent key.
- Expo `DeviceNotRegistered` marks that device `disabled`; it is skipped from then on and the
  flag clears when a live app registers the token again. Never throws.
- Sign-out deletes the device row. A changed device token is re-registered
  (`addPushTokenListener`). If the user denied permission the app does not ask again.

## Owner checklist to turn push on

Android (FCM, delivered through Expo):

1. Firebase console: create a project (one project is fine for all environments).
2. Add an Android app for each package name `app.config.ts` produces:
   - `com.eticketsgo.customer` (production)
   - `com.eticketsgo.customer.preview` (the `qa` and `preview` EAS profiles; QA and UAT share it)
   - `com.eticketsgo.customer.dev` (development client)
3. Download `google-services.json` (it holds all the apps you added).
4. In EAS, store it as a **file** environment variable named `GOOGLE_SERVICES_JSON` for the
   environments that build with it: `production`, `preview` (used by `qa` and `preview`), and
   `development`. Never commit the file.
5. Firebase > Project settings > Service accounts > create a key for FCM HTTP v1 (JSON). Upload
   it with `eas credentials` > Android > the build profile > Push Notifications (FCM V1). This
   key goes to **Expo**, not Railway, and not into the repo.
6. Build the app again (the file is read at build time). Test on a physical device.

iOS (APNs):

7. Apple Developer > Keys: create a key with Apple Push Notifications service (APNs) enabled,
   download the `.p8`, note the Key ID and Team ID. Upload it with `eas credentials` > iOS.
8. Important: the iOS app in this repo is the SwiftUI app in `apps/customer-ios`, not the Expo
   app. It has **no push code at all** (no permission request, no remote-notification
   registration, no APNs entitlement, no token upload, no tap handling, and the Profile
   "Notifications" row is a "coming soon" placeholder). The APNs key does nothing until that is
   built, which is a separate piece of work. Android is the platform this checklist enables.

Then:

9. QA: set `PUSH_PROVIDER=expo` on the QA API (Railway variable, changed by whoever deploys).
   `EXPO_ACCESS_TOKEN` is optional, needed only if "Enhanced push security" is turned on in the
   Expo dashboard (then add it as a secret to the API).
10. Prove it on QA: install a `qa` build, sign in, book, accept the prompt, check
    `GET /users/me/devices` shows a row, confirm a booking and see the push, tap it (app open,
    in the background, and killed), then repeat for a refund and a reschedule.
11. Only after QA is proven, repeat for PROD (production build, `PUSH_PROVIDER=expo`).

### QA / PROD isolation

A device token is registered with the API the build points at, so a QA API only ever holds
tokens from QA builds. `eas.json` pins this: `qa` -> `api-qa.eticketsgo.com`, `preview` ->
`api-uat.eticketsgo.com`, `production` -> `api.eticketsgo.com`, `development` -> a local API.
Keep it that way: never point a profile at another environment's API.

## Not covered

- iOS push (see step 8).
- A preferences screen for push per type (the API supports it; the app has no toggle, and a
  toggle that changes nothing would be a lie).
- Testing delivery: needs the credentials above and a physical device.
