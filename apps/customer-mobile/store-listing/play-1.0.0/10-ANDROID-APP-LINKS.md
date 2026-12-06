# Android App Links: what is ready, and the safe order to switch them on

App Links let a `https://www.eticketsgo.com/events/<slug>` or `/movies/<slug>` link open the
app directly instead of the website. Android only does this after it has checked
`https://www.eticketsgo.com/.well-known/assetlinks.json` and found the app's package and the
SHA-256 of the certificate **that signed the installed app**.

Updated 2026-12-06 for versionCode 15. Production still returns 404 for the file, so today no
phone opens any website link in the app.

## 1. What is already done (engineering)

| Part                          | State                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| App intent filter (vc15)      | `autoVerify=true` for `https://www.eticketsgo.com`, path prefixes `/events/` and `/movies/` only (PR 730, `APP_LINK_PATH_PREFIXES`)  |
| App intent filter (vc12-vc14) | `/events`, `/movies` **and `/booking`**. Section 3 explains why this sets the order                                                  |
| Package name                  | `com.eticketsgo.customer` (permanent)                                                                                                |
| Website file                  | `apps/customer-web/app/.well-known/assetlinks.json/route.ts`. Reads `ANDROID_APP_LINKS` at request time; 404 while unset             |
| Format of `ANDROID_APP_LINKS` | `package:SHA256`, comma-separated. Several fingerprints for one package are merged into one statement. Malformed entries are ignored |
| Not redirected                | The locale middleware skips any path with a dot, so the file is served directly with `application/json`, as Android requires         |
| Checked on 2026-12-06         | Production returns 404 (unset). The vc15 claim was checked on an emulator (section 5)                                                |

**Which links open where with vc15** (`pm query-activities` against the vc15 bundle):

| Link                                                                                                      | Opens                                         |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `/events/<slug>`, `/movies/<slug>`                                                                        | The app, on that page (once App Links are on) |
| `/booking/access/<token>` (guest ticket email), `/booking/find`, `/booking/<id>/confirmation`, `/payment` | Browser                                       |
| `/events`, `/movies` (the lists), `/checkout/...`, `/login`, every other page                             | Browser                                       |
| `etickets://...` (Stripe return, the app's own links)                                                     | The app (not affected by App Links)           |

## 2. The two certificates (do not mix them up)

| Certificate                     | Who holds it                               | SHA-256                                                                                           | Goes in `ANDROID_APP_LINKS`?                                                           |
| ------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **Upload key** certificate      | EAS (Expo), used to sign the AAB we upload | `86:D8:AE:AD:09:E7:46:5B:A8:3B:DC:79:56:A9:97:79:17:AD:A5:64:FE:56:78:7D:57:01:71:BC:F5:D5:E3:2A` | **No.** Play re-signs every install, so no phone ever runs an app signed with this key |
| **App signing key** certificate | Google (Play App Signing)                  | `73:9F:24:48:2A:E8:07:1B:D5:BD:88:C4:83:91:7D:5E:BB:C2:72:89:45:10:55:E2:90:FB:F0:F0:97:67:B3:94` | **Yes.** This is the certificate on every phone that installs from Play                |

The app signing value was read on 2026-12-05 from the vc14 that Play installed on the owner's
moto g31 (installer `com.android.vending`; certificate `CN=Android, O=Google Inc.`). It is a
public value. **Before it is used, the owner confirms it matches** Play Console > the app >
**Test and release > Setup > App integrity > App signing > App signing key certificate >
SHA-256**. Play Console shows a ready-made Digital Asset Links JSON on the same page; it must
match what our route serves.

Internal app sharing uses yet another key. Its links will not verify, which is expected; test
App Links with an Internal testing install.

## 3. Why no phone may still run vc14

vc14 claims `https://www.eticketsgo.com/booking*`. The app has no screen for any website
booking page, so it opens Home. Today that is harmless, because nothing is verified. Once
`assetlinks.json` lists the Play fingerprint:

- every phone with **vc14 from Play** verifies the domain (same Play signing certificate) and
  from then on opens `/booking/access/<token>` **in the app, on Home**. A guest who taps "View
  your tickets" in their ticket email does not see their tickets.
- a phone with **vc15** opens only event and film pages in the app; the guest link stays in
  the browser.

Three more facts decide the order:

- **Uploading vc15 does not update testers' phones.** Play updates apps on its own schedule
  (often only on Wi-Fi while charging, or never if a tester turned auto-update off). Each
  tester should open the Play Store and update by hand.
- **The app does not show its version code.** Settings > Apps > ETicketsGo shows `1.0.0` for
  both. Tell them apart on Home: vc15 shows the **whole** poster at the top in its own shape;
  vc14 crops it into a tall box. Play Console statistics can also count installs by version.
- **Android remembers a verification.** It re-checks on install and update and retries
  failures, but removing the file does not at once un-verify a phone that already verified.
  A rollback (section 7) is slow on devices, so avoid needing one.

Real buyers are not affected today: the app is in Internal testing only, so every vc14
install is a tester's phone that you can list and update.

## 4. Safe activation sequence (each production step needs your approval)

| Step | Who                         | Action                                                                                                                                                    | Done when                                                                                   |
| ---- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 1    | Owner                       | Upload `eticketsgo-1.0.0-vc15.aab` to Internal testing (guide step 3). Never promote vc14 to another track                                                | Play shows 1.0.0 (15) on Internal testing                                                   |
| 2    | Owner and testers           | Every tester updates in the Play Store app (ETicketsGo > Update)                                                                                          | Each tester confirms Home shows the whole poster; Play Console shows no active vc14 install |
| 3    | Owner                       | Confirm the app signing SHA-256 in Play Console equals the value in section 2                                                                             | Owner says it matches                                                                       |
| 4    | Engineering, after approval | Production `customer-web`: `set-var.mjs PROD customer-web ANDROID_APP_LINKS --from-file <file>` (skipDeploys), then `redeploy-same.mjs PROD customer-web` | set-var reports no deployment started; the redeploy runs the same commit as before          |
| 5    | Engineering                 | The checks in section 5                                                                                                                                   | All pass                                                                                    |

The value for step 4 (one line):

```
ANDROID_APP_LINKS=com.eticketsgo.customer:73:9F:24:48:2A:E8:07:1B:D5:BD:88:C4:83:91:7D:5E:BB:C2:72:89:45:10:55:E2:90:FB:F0:F0:97:67:B3:94
```

- The route reads the variable at request time, so no rebuild is needed.
- On Railway a variable change without `skipDeploys` deploys the branch head. Always use
  `set-var.mjs` (skipDeploys) and then `redeploy-same.mjs`, so no other code ships with it.
- Step 4 is independent of the other runbook steps (`12-PRODUCTION-RUNBOOK.md`) and can be
  done on another day.
- **A tester who cannot update** (lost phone, no access): before step 4, ask them to uninstall
  the app, or on that phone turn off Settings > Apps > ETicketsGo > Open by default > "Open
  supported links". Do not go ahead while a known vc14 phone is in use.

## 5. Checks after step 4

1. `curl -s -i https://www.eticketsgo.com/.well-known/assetlinks.json` returns HTTP 200,
   `application/json`, with `"package_name":"com.eticketsgo.customer"` and the fingerprint.
2. Google's checker lists the statement:
   `https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://www.eticketsgo.com&relation=delegate_permission/common.handle_all_urls`
3. On a tester phone with vc15 from Play:
   `adb shell pm verify-app-links --re-verify com.eticketsgo.customer`, wait 30 seconds, then
   `adb shell pm get-app-links com.eticketsgo.customer` shows `www.eticketsgo.com: verified`.
4. Tap a `https://www.eticketsgo.com/events/<slug>` link in a message or email: the app opens
   on that event; one Back leaves it.
5. Tap a guest ticket link (`/booking/access/<token>` from the email of a guest booking you
   own): it opens **in the browser** and shows the tickets. `/login` and `/checkout/...` stay
   in the browser too.

**Rehearsed on an emulator on 2026-12-06** (vc15 universal APK, Android 15; the domain was
marked as selected by hand, because production still serves 404): the event link opened the
app on the event page; the guest link `/booking/access/...` opened Chrome. With vc14 on the
same emulator, the guest link resolved to the app: the failure section 3 describes.

## 6. iOS

The iOS association file (`apple-app-site-association`) also returns 404 in production, and
the iOS app's entry lists `/booking/*` too. Fix it the same way before any iOS release. It
does not affect Android.

## 7. Rollback

Delete `ANDROID_APP_LINKS` (`set-var.mjs ... --delete`, skipDeploys), then
`redeploy-same.mjs PROD customer-web`. The file returns 404. New installs stop verifying at
once. Phones that already verified fall back to the browser only after Android re-checks (an
app update, a reinstall, or its periodic re-check). On one phone, turning "Open supported
links" off (section 4) takes effect at once. Nothing else depends on the file.
