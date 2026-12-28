# Mobile development and release policy

Owner decision, 2026-12-16. This is permanent: change it only with the owner's approval.

## The rule

Expo (EAS) cloud builds cost credits. We use them only for an owner-approved release
candidate, never for a single fix or a pull request.

| Stage                                 | Where the app is built                                                                               | Who approves                |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------- |
| Development and fixes                 | On this computer (`npx expo run:android`), emulator or the test phone                                | Nobody; this is normal work |
| Pull requests and merges              | No app build. CI runs the checks only (doctor, typecheck, lint, unit tests, web export)              | Normal PR review            |
| Release candidate                     | Locally first. All mobile fixes for the release are batched into one candidate and tested on devices | -                           |
| Production EAS build                  | `eas build --profile production`, run once, after local testing is complete                          | **Owner**                   |
| Google Play upload / App Store submit | From that production build                                                                           | **Owner**                   |

## What CI does

- `Mobile CI` runs on every pull request and every push to `main`: checks only.
- The `EAS build` job runs **only** when someone runs the workflow by hand on `main`
  (Actions > Mobile CI > Run workflow) with **Queue an EAS cloud build** ticked. It never
  runs on a merge.
- Before 2026-12-16 every app merge queued a QA cloud build: 26 in the first half of
  December, almost none of them installed by anyone.

## Building locally (no credits)

From `apps/customer-mobile`, with the test phone plugged in (USB debugging on):

```bash
export ANDROID_HOME="$LOCALAPPDATA/Android/Sdk"
# Point at QA for journeys that write (bookings, refunds). Use the PROD URL only to browse.
export EXPO_PUBLIC_ENV=development EXPO_PUBLIC_API_URL=https://api-qa.eticketsgo.com/api EXPO_PUBLIC_WEB_HOST=qa.eticketsgo.com
npx expo run:android            # debug build, installs as "ETicketsGo (Dev)"
```

- The first build takes about 20 minutes; later builds are much faster.
- Do not pass `--device <serial>`: it wants the device name. With one phone connected,
  leave it out.
- The "(Dev)" app has its own package id (`com.eticketsgo.customer.dev`), so it never touches
  the store app on the same phone.
- For a release-like build, run `npx expo run:android --variant release`. That is still local and
  free.

## Release checklist (before asking for the production EAS build)

1. All fixes for the release are merged to `main`; CI is green on the exact commit.
2. A local build from that commit has been walked on a real phone: discovery and location,
   event, checkout (test payment), tickets, refund request, deep links, sign-in, account
   deletion, notification settings, saved events, the update prompt.
3. An independent review of the release diff.
4. The owner approves the production EAS build, and later the store upload, as separate
   steps.

## Checking credit use

```bash
cd apps/customer-mobile && npx eas-cli build:list --limit 50 --json --non-interactive
```

Usage and the plan are on expo.dev > Account > Billing.
