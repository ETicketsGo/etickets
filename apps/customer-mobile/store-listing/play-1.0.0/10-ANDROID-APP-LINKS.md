# Android App Links: what is ready and what the owner provides

App Links let a `https://www.eticketsgo.com/events/...`, `/movies/...` or `/booking/...` link
open the app directly instead of the website. Android only does this after it has checked
`https://www.eticketsgo.com/.well-known/assetlinks.json` and found the app's package and the
SHA-256 of the certificate **that signed the installed app**.

## 1. What is already done (engineering)

| Part                          | State                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| App intent filter             | `autoVerify=true` for `https://www.eticketsgo.com` paths `/events`, `/movies`, `/booking` (release manifest, vc12 and vc13)          |
| Package name                  | `com.eticketsgo.customer` (permanent)                                                                                                |
| Website file                  | `apps/customer-web/app/.well-known/assetlinks.json/route.ts`. Reads `ANDROID_APP_LINKS` at request time; 404 while unset             |
| Format of `ANDROID_APP_LINKS` | `package:SHA256`, comma-separated. Several fingerprints for one package are merged into one statement. Malformed entries are ignored |
| Not redirected                | The locale middleware skips any path with a dot, so the file is served directly with `application/json`, as Android requires         |
| Checked on 2026-12-05         | Production returns 404 (unset). The route handler returns the right JSON when set, and 404 for unset or malformed values             |

## 2. The two certificates (do not mix them up)

| Certificate                     | Who holds it                                           | SHA-256                                                                                             | Goes in `ANDROID_APP_LINKS`?                                                           |
| ------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **Upload key** certificate      | EAS (Expo), used to sign the AAB we upload             | `86:D8:AE:AD:09:E7:46:5B:A8:3B:DC:79:56:A9:97:79:17:AD:A5:64:FE:56:78:7D:57:01:71:BC:F5:D5:E3:2A`   | **No.** Play re-signs every install, so no phone ever runs an app signed with this key |
| **App signing key** certificate | Google (Play App Signing), created at the first upload | **Not known yet.** Play Console shows it only after the app exists and the first bundle is uploaded | **Yes.** This is the certificate on every phone that installs from Play                |

Internal app sharing in Play Console uses yet another key. Its links will not verify, which is
expected; test App Links with an Internal testing install.

No fingerprint is guessed or invented here. The app signing SHA-256 must be copied from Play
Console.

## 3. What the owner provides

After the first upload to Internal testing (guide step 3):

1. Play Console > the app > **Test and release > Setup > App integrity > App signing**.
2. Copy **"App signing key certificate" > SHA-256 certificate fingerprint**. It is 32 pairs
   of hexadecimal digits separated by colons.
3. Send it to engineering, or paste it yourself in step 4. It is a public value, not a secret.
   Play Console also shows a ready-made Digital Asset Links JSON on the same page; it must
   match what our route serves.

## 4. Applying it (production change, needs your approval)

On the production `customer-web` service, set:

```
ANDROID_APP_LINKS=com.eticketsgo.customer:<APP SIGNING SHA-256>
```

The route reads the variable at request time, so no rebuild is needed. On Railway a variable
change starts a deploy of the branch head: set it with `skipDeploys` and redeploy the running
image (the pinned procedure), so that no other code ships with it.

## 5. Checks after it is set

1. `curl -s https://www.eticketsgo.com/.well-known/assetlinks.json` returns HTTP 200,
   `application/json`, with `"package_name":"com.eticketsgo.customer"` and the fingerprint.
2. Google's checker:
   `https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://www.eticketsgo.com&relation=delegate_permission/common.handle_all_urls`
   lists the statement.
3. On a phone with the app installed from the Internal testing link:
   `adb shell pm verify-app-links --re-verify com.eticketsgo.customer`, wait 30 seconds, then
   `adb shell pm get-app-links com.eticketsgo.customer` shows `www.eticketsgo.com: verified`.
4. Tap a `https://www.eticketsgo.com/events/<slug>` link in a message or email: the app opens
   on that event. `/checkout`, `/login` and other pages still open in the browser.

## 6. Rollback

Unset `ANDROID_APP_LINKS` (again with `skipDeploys`, then redeploy the running image). The file
returns 404 and phones fall back to opening links in the browser after their next check.
Nothing else depends on it.
