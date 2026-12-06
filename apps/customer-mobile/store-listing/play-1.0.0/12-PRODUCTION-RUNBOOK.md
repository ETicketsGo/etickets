# Production runbook: Build 13 server changes, flags and App Links

Every step that touches production needs the owner's explicit approval at that step.
Nothing here has been run in production. Written 2026-12-05; updated 2026-12-06 after the same
sequence was run and certified on QA (section 3, item 4).

## 1. What ships

Production today (2026-12-05 release): `api`, `worker` and `customer-web` run main
**9315c639**. `organizer-web` and `admin-web` run **c0717a6e**.

Deploy main **4f606ad3** (`4f606ad32fe4d8c31b820839fe65e3bde0be8aac`), the commit certified on QA
on 2026-12-06 and the one Android vc14 is built from. It adds the following on top of 9315c639.
Everything else on main since 9315c639 is app code (PRs 719, 720, 723, 725) or documentation.

**Android vc15** is built from main ec8afc97. Between 4f606ad3 and ec8afc97 only
`apps/customer-mobile` changed (PRs 728, 729, 730), so the server code is identical. Keep the
pins below on 4f606ad3, the commit QA certified for the servers. Deploying ec8afc97 instead
would ship the same server code.

| PR  | Service                                        | Change                                                                                                                                      |
| --- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 722 | `api` (and `worker`, which runs the same code) | The Stripe page names the event, not "ETicketsGo booking <id>". The booking id stays in Stripe metadata. Prices, fees and payouts unchanged |
| 723 | `customer-web`                                 | `/checkout/success` and `/checkout/cancel` hand an Android buyer back to the app, with an "Open the ETicketsGo app" button                  |

- **No database migration.** The diff 9315c639..4f606ad3 has no `prisma` change.
- **No change to organizer-web or admin-web.** Leave them on c0717a6e.
- **No money code.** Only the Stripe product name and the return pages change.
- The API side of the app return (`returnTo: 'app'`, `APP_CHECKOUT_RETURN_ENABLED`) is
  **already in production** (it shipped before 9315c639) and is switched off.

## 2. Is anything broken for app buyers before this runs?

No. Each state is safe:

| State of production                       | What an Android app buyer sees                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Today (flag off, old website)             | **India (Razorpay, the only paid route in production):** Razorpay's own screen in the app. Not affected by any of this. **Stripe (US):** no USD event is on sale in production, so it cannot be reached. If one were: the buyer pays, sees the website's page, closes it, and the app shows the paid booking (the vc12 behaviour) |
| New website, flag still off               | The same. The website only hands over when Stripe's return carries `via=app`, which the API adds only with the flag on                                                                                                                                                                                                            |
| New website and flag on                   | Stripe's success page hands back to the app; the app reads the booking status from the server                                                                                                                                                                                                                                     |
| Flag on but the OLD website (wrong order) | The same as today. Avoid it anyway: **always deploy the website before switching the flag on**                                                                                                                                                                                                                                    |

The app never confirms a payment from a link. It always asks the API, which only shows a
booking to its owner.

## 3. Before you start

1. Owner approval for this release, recorded in the release note.
2. **Freeze ledger:** `C:/etg-wt/prod-deploy-kit/prod-freezes.json` must have no `"status": "active"`
   freeze that 4f606ad3 contains. Today it has none.
3. **Not during a sale you care about.** Choose a quiet hour. There is no US sale in
   production today; check again on the day.
4. **QA first: DONE 2026-12-06.** QA runs 4f606ad3 on api, worker and customer-web, with
   `APP_CHECKOUT_RETURN_ENABLED=true` and `NEXT_PUBLIC_APP_RETURN_SCHEME_ANDROID=etickets`.
   A Stripe sandbox payment made in the Android app returned to the app and showed the
   booking Confirmed. Results: `06-QA-SECURITY-CERTIFICATION.md`, section 3.
5. Record the current deployment id of `api`, `worker` and `customer-web` with
   `node state.mjs` (read-only). These are the rollback targets.

## 4. Backup

There is no migration, so this is a precaution. Run `predeploy-backup.sh` with
`BACKUP_LABEL=production`, inside the production Postgres container over Railway SSH. It is
read-only on the live database: it dumps from one snapshot, restores into a scratch database,
compares the counts of every table and keeps the dump.

Also confirm that last night's backup and the R2 off-site copy both succeeded (the backup
alert email or the admin backup tile).

## 5. Sequence

All commands are from `C:/etg-wt/prod-deploy-kit`, with the production project token in
`RAILWAY_TOKEN` (never printed). Each deploy is pinned to a commit. Each variable is set with
`skipDeploys`, so nothing else ships.

| Step | Action                                                                                                                                                                                                                                               | Check before going on                                                                                                                                 |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `customer-web`: set `NEXT_PUBLIC_APP_RETURN_SCHEME_ANDROID` to `etickets` (`set-var.mjs PROD customer-web NEXT_PUBLIC_APP_RETURN_SCHEME_ANDROID --from-file <file>`, `CONFIRM_PROD_VARIABLE=customer-web:NEXT_PUBLIC_APP_RETURN_SCHEME_ANDROID`)     | set-var reports that no deployment started                                                                                                            |
| 2    | `customer-web`: `deploy-pinned.mjs PROD customer-web 4f606ad32fe4d8c31b820839fe65e3bde0be8aac` (`CONFIRM_PROD_DEPLOY=customer-web@4f606ad32fe4d8c31b820839fe65e3bde0be8aac`)                                                                         | `/en` loads; `/checkout/success?booking=x` on a desktop browser looks as before (no app button); `verify-deployed.mjs` shows customer-web on 4f606ad3 |
| 3    | `api`: `deploy-pinned.mjs PROD api 4f606ad32fe4d8c31b820839fe65e3bde0be8aac`. The pre-deploy step reports "No pending migrations"                                                                                                                    | `/api/ready` is ok; the public quote for the live India event is unchanged (section 6)                                                                |
| 4    | `worker`: `deploy-pinned.mjs PROD worker 4f606ad32fe4d8c31b820839fe65e3bde0be8aac`                                                                                                                                                                   | Worker healthy; 22 repeatable jobs still listed (`rel/redis-jobs-prod-ro.js`, read-only)                                                              |
| 5    | **Flag:** `api`: set `APP_CHECKOUT_RETURN_ENABLED` to `true` (set-var), then `redeploy-same.mjs PROD api` (same image, new variables)                                                                                                                | Section 6, step "app return"                                                                                                                          |
| 6    | **App Links, only after every tester runs vc15:** `customer-web`: set `ANDROID_APP_LINKS` to `com.eticketsgo.customer:<Play APP SIGNING SHA-256>`, then `redeploy-same.mjs PROD customer-web`. Order and value: `10-ANDROID-APP-LINKS.md`, section 4 | `https://www.eticketsgo.com/.well-known/assetlinks.json` returns 200 with that fingerprint                                                            |

- Step 6 is independent of steps 1-5 and can be done on another day.
- Use the **App signing key certificate**: 73:9F:24:...:B3:94, read from the Play install;
  the owner confirms it in Play Console (Test and release > Setup > App integrity > App
  signing). Do **not** use the EAS upload key (86:D8:AE:...:E3:2A).
- **Not while any phone runs vc14.** vc14 claims the website's `/booking` pages, so a guest's
  ticket email link would open the app on Home. Upload vc15, have every tester update, then
  run step 6.

## 6. Smoke tests and money checks

Run each after the step named. None of them makes a payment.

1. **Deploy facts:** `node scripts/deploy/verify-deployed.mjs` against production. Each
   service is on the expected commit.
2. **Money unchanged (after step 3):**
   - Ask for the public quote for the live India event's cheapest ticket
     (`POST /api/bookings/quote`, anonymous, read-only).
   - It must equal the quote taken before step 1. On 2026-12-05, for the Rs 249 ticket:
     total 25398 paise, payment fee 498, tax 0.
   - A different total means stop and roll back.
3. **Stripe name (after step 3):** only when a USD event is on sale. Open its Stripe page and
   do not pay. The line item shows the event title. In the Stripe Dashboard, the Checkout
   Session metadata still holds the booking id. Without a US event, rely on the QA check.
4. **App return (after step 5):** on an Android phone with vc15, run one real Stripe payment
   only with the owner's approval. Without one:
   - Open `https://www.eticketsgo.com/en/checkout/success?booking=<an id>&via=app` in Chrome
     on Android. The "Open the ETicketsGo app" button opens the app.
   - The app shows that booking only to its owner; anyone else sees "We could not load this
     booking".
5. **Finance (after step 4):**
   - The admin Finance page and the payout list show the same totals as before.
   - No new failed webhooks (admin webhook list).
   - No new dead-letter notifications.
6. **Logs:** 10 minutes of `api` and `customer-web` logs with no new error type
   (`logs-wide.mjs`).

### What QA showed (2026-12-06), to expect in production

- `set-var.mjs` with `skipDeploys` started no deployment; each pinned deploy took 1.5-2 min
  (api 105 s, customer-web 92 s) and reported the expected commit.
- `organizer-web` and `admin-web` stay on c0717a6e: nothing they use changed since 9315c639.
  `verify-deployed.mjs` lists them as "behind"; that is expected here.
- **The iOS hand-over is not configured in QA** (`NEXT_PUBLIC_APP_RETURN_SCHEME` unset), so on
  an iPhone the success page goes to the website's confirmation page, exactly as before. Check
  production's value before step 1 (read-only) and leave it unchanged.
- On a phone that has BOTH the QA app and the production app, Android asks which app should
  open `etickets://`. A buyer has only one, so this is a test-device effect.
- The live India quote did not move: Rs 699 + Rs 15 + Rs 14.28 = Rs 728.28 before and after.

## 7. Rollback

| What to undo        | How                                                                                                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The app return only | Delete `APP_CHECKOUT_RETURN_ENABLED` on api (`set-var.mjs ... --delete`), then `redeploy-same.mjs PROD api`. Buyers return to the vc12 behaviour                                                    |
| App Links           | Delete `ANDROID_APP_LINKS`, then `redeploy-same.mjs PROD customer-web`. Links open the website again                                                                                                |
| A service           | `rollback.mjs PROD <service> <deployment id recorded in section 3> <commit prefix>` (`CONFIRM_PROD_ROLLBACK=<service>@<id>`). It restores that deployment's image **and its variables**, in 10-30 s |

**Variables after a rollback.** A rollback restores the old variable snapshot. A variable
set after that deployment (the flag, App Links) is no longer in the running container, even
though the variable list still shows it. Re-apply it with `redeploy-same.mjs` once the
service is back on the new code.

No database step needs undoing: there is no migration.

## 8. Reviewer account and free event (owner, production)

The full procedure is in `04-REVIEWER-ACCESS.md`. In short:

1. **A real free event that really takes place,** published by the company's own approved
   organizer.
   - Online, in the United States, at least 30 days ahead, capacity 200.
   - An honest description, for example a monthly free "how to buy and use tickets" video
     session.
   - Never a fake or "test" listing.
2. **A dedicated reviewer customer account,** made through the normal email sign-up.
   - Ordinary CUSTOMER role, no special flag, no bypass, no test OTP.
   - Password from the password manager, entered only in Play Console > App access.
3. Sign in once on the website and once in the app with it.

Engineering does not create either without the owner's approval.
