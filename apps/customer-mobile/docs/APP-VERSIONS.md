# App version management

The app asks the API at launch, and again when it returns to the foreground (at most once every
6 hours), whether it is too old. The answer is the same for every market.

- API: `GET /public/app-config?platform=android|ios` (public, cached for a minute). Nothing set
  means no prompt at all.
- Admin: Settings, "App versions". Only a Super Admin can change it. Every change is in the audit
  log (`APP_VERSION_CONFIG_UPDATED`), with before and after.
- App: `src/services/app-version.ts` (the rules) and `src/components/update-gate.tsx` (the screens).
  The installed version is read from the native build (`Constants.nativeAppVersion`).

## What people see

| Their version          | Mandatory updates on | They see                                                                                        |
| ---------------------- | -------------------- | ----------------------------------------------------------------------------------------------- |
| Below the minimum      | on                   | A full screen with one "Update" button. No way to close it.                                     |
| Below the minimum      | off                  | The optional update sheet (if also below latest)                                                |
| Below the latest       | any                  | A sheet with "Update" and "Not now". "Not now" is remembered until a newer latest is published. |
| At or above the latest | any                  | Nothing                                                                                         |

If the API is slow (over 5 seconds), down, or sends something odd, the app shows nothing and works
as normal. The check never delays start-up.

## Rolling out an update safely

1. Publish the new build in the store and wait until you can download it from the public store page.
2. In Admin, set the **latest version** to it, tick "This version is live in the store", and save.
   Customers now get the optional prompt. A latest version that is not ticked live is saved but
   never shown to customers.
3. Wait (days, not hours) while people update.
4. Only then raise the **minimum supported version**, if old builds must stop working. The admin
   refuses a minimum above the last version you confirmed live, and a minimum above the latest.
5. Keep "Mandatory updates on" ticked for the minimum to block anyone.

## Kill switch

If a minimum was raised by mistake, or a store problem means people cannot update, untick
"Mandatory updates on" for that platform and save. Blocking stops for every app at its next check
(a minute of cache, plus the app's own 6 hour spacing; closing and reopening the app checks at once).
The optional sheet can still show; clear the latest version's message or lower nothing else needed.

## Notes

- Versions are `x.y.z` only. The Android build number (versionCode) is not compared.
- The mobile app has no French strings today, so the prompts are English only like the rest of the app.
