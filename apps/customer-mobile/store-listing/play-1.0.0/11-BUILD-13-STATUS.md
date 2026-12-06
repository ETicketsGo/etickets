# Build 13 (Android 1.0.0, versionCode 13): status on 2026-12-05

> **Superseded on 2026-12-06 by versionCode 14, and later that day by versionCode 15** (main ec8afc97, PRs 729 and 730).
> vc14: (main 4f606ad3, which adds PR 725). The QA
> blocker in section 6 is resolved: QA was restored and certified on 2026-12-06. Current
> results are in `06-QA-SECURITY-CERTIFICATION.md`; this page is kept as the vc13 record.

**vc13 is built and verified** from main 333552cb (EAS e73abd68), after PRs 722, 723 and 724
were approved and merged. Results are in `06-QA-SECURITY-CERTIFICATION.md`. It is **not fully
certified**: the QA deploy of the website and API is blocked (section 6) and vc13 has not run
on a physical phone. Nothing was deployed to production, and nothing was uploaded to Google
Play. vc12 stays as a fallback.

## 1. Pull requests

| PR  | What                                                                      | State                              |
| --- | ------------------------------------------------------------------------- | ---------------------------------- |
| 719 | Empty Home names the country                                              | Merged (main 9fa95fa1)             |
| 720 | Stage label                                                               | Merged (main 8c46317b)             |
| 721 | Android Play docs for vc12                                                | Merged (main 1bb7eb61, CI green)   |
| 722 | Stripe page shows the event name, not the internal booking number         | Merged (main bda2673d)             |
| 723 | Stripe checkout returns to the Android app (app, website, runtime config) | Merged (main 4262c6ca)             |
| 724 | Play docs for vc13 prep                                                   | Merged (main 333552cb)             |
| 725 | D11: an event or film link opened its page twice                          | Open, CI green. **Needs approval** |
| 726 | India GST production findings (docs)                                      | Open. **Needs approval**           |

## 2. What PR 723 does

1. The app asks the API to pay with `returnTo: 'app'` on Android only. iOS and the website
   send nothing new.
2. Where the API allows it (`APP_CHECKOUT_RETURN_ENABLED=true`), Stripe's success and cancel
   pages carry `via=app`.
3. The website's `/checkout/success` and `/checkout/cancel` pages, on an Android browser,
   hand over to `etickets://checkout/return?booking=<id>` (or `/cancel`). They also show an
   **"Open the ETicketsGo app"** button. Chrome on Android does not open an app from a page
   without a tap, so for most buyers the button is the step that brings them back. Without
   the app, the button does nothing and the page says to open the app's Tickets tab.
4. The app receives that link:
   - checkout is waiting for this booking: checkout re-reads the booking from the server and
     shows the result. Nothing else navigates;
   - otherwise (Android closed the app while paying, or the link is opened again later): the
     booking screen opens, after sign-in if needed.
5. The link carries only a booking id. It proves nothing: the booking screen reads the status
   from the API, which shows a booking only to its owner. A forged or repeated link cannot
   confirm a payment, create an order or open someone else's booking.

## 3. Production settings PR 723 needs (owner approval, after merge)

| Service        | Setting                                          | Why                                                         |
| -------------- | ------------------------------------------------ | ----------------------------------------------------------- |
| `api`          | `APP_CHECKOUT_RETURN_ENABLED=true`               | Marks Stripe's return pages `via=app` for app payments      |
| `customer-web` | `NEXT_PUBLIC_APP_RETURN_SCHEME_ANDROID=etickets` | The scheme the Android hand-over uses. Read at request time |

Set both with `skipDeploys` and redeploy the running image (pinned procedure), so that no
other code ships with them. Until they are set, app buyers still finish on the website and
return to the app themselves, as in vc12; nothing breaks.

PR 722 changes only the name on the Stripe page. Deploy it outside an active US sale.

## 4. Device results (QA builds of PR 723, 2026-12-05)

Devices: Android 16 emulator (Pixel image, API 36) and the moto g31. QA API,
Stripe sandbox, Razorpay test mode. The website part of PR 723 is not on QA (QA deploy is
blocked, section 6), so the hand-over link was sent with `adb` exactly as the new page's
button sends it; the page itself was checked on the moto against a local build.

| #   | Check                                                                    | Result                                                                                                                                                                             |
| --- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Website success page on an Android phone (local build, moto g31)         | Panel and "Open the ETicketsGo app" button shown. Tapping it opened the app. Without a tap Chrome only offered its own "open in app" prompt                                        |
| 2   | Stripe sandbox payment, then the return link while checkout waits (warm) | **Pass.** Browser closed, app showed the booking Confirmed with its QR. One booking screen; Back goes to the event                                                                 |
| 3   | Same link sent twice later (repeated callback)                           | **Pass.** One booking screen                                                                                                                                                       |
| 4   | Return link with the app closed (cold start), own booking                | **Pass** after fix a8a8f4a1 (before it, Home opened: defect D9, found here)                                                                                                        |
| 5   | Return link for another account's booking                                | **Pass.** "We could not load this booking"; nothing shown                                                                                                                          |
| 6   | Cancel link while checkout waits                                         | **Pass.** Browser closed; "Payment not completed"; hold kept; no navigation                                                                                                        |
| 7   | Cancel link for a paid booking                                           | **Pass.** Shows Confirmed (the server decides, not the link)                                                                                                                       |
| 8   | Malformed link, bad booking id                                           | **Pass.** Nothing opens / Home                                                                                                                                                     |
| 9   | Background during Stripe, back through the launcher                      | **Pass.** Browser closed, server asked, "Payment not completed", hold kept                                                                                                         |
| 10  | Pay again on the same booking                                            | **Pass.** Same booking and Stripe session reused; no second order                                                                                                                  |
| 11  | Signed out, return link, sign in                                         | **Pass** after fix 7bc0ed20: the booking opens after sign-in; Back goes to Home. Before it, Home opened (defect D10, older than this work, affected every link that needs sign-in) |
| 12  | Razorpay test payment (Hyderabad, netbanking)                            | **Pass.** Confirmed with QR                                                                                                                                                        |
| 13  | Refund request                                                           | **Pass.** "Requested, waiting for the organizer"                                                                                                                                   |
| 14  | Offline (airplane mode), cold start                                      | **Pass.** Saved tickets and QR open                                                                                                                                                |

Builds: EAS QA 17108eb9 (a8a8f4a1) for rows 1-10 and 12-14; EAS QA 7cc30b34 (7bc0ed20) for
row 11 plus a cold-start re-check of rows 4 and 14. Automated: mobile Jest 378/378, typecheck
and lint clean; website Vitest 803/803; API payments suites green (PR 722).

## 5. Defects found in this round

| #   | Severity | Defect                                                                                                      | State                      |
| --- | -------- | ----------------------------------------------------------------------------------------------------------- | -------------------------- |
| D9  | High     | The return link opened Home: the app's link handler did not know `checkout/` and overrode the booking route | Fixed in PR 723 (a8a8f4a1) |
| D10 | Medium   | A signed-out link that needs an account opened Home after sign-in (sign-in closed itself over the booking)  | Fixed in PR 723 (7bc0ed20) |

D11 (older, low): the router and the link handler both acted on event and film links, so an
event link could stack the page twice (Back needed two presses). Still in vc13. Fixed in PR 725:
the link handler is now the only one that navigates, and it skips a page that is already
showing, while a later visit to the same page still opens it. Checked on an emulator (6 cases).

## 6. Blockers and owner actions

1. **QA deploy.** The Railway QA project token in `~/.railway-qa-token` was deleted on the
   Railway side ("Project Token not found"). The GitHub `qa` environment secret
   `RAILWAY_TOKEN_QA` has been rejected since 2026-11-05 ("Invalid RAILWAY_TOKEN"). To fix:
   - Railway: open the ETicketsGo project, Settings > Tokens, and create a project token
     for the `qa` environment.
   - Save it to `~/.railway-qa-token` (one line, nothing else).
   - Run `gh secret set RAILWAY_TOKEN_QA --env qa` and paste it.
     Then main 333552cb is deployed to QA (api, worker, customer-web) with
     `APP_CHECKOUT_RETURN_ENABLED=true` and `NEXT_PUBLIC_APP_RETURN_SCHEME_ANDROID=etickets`,
     and a Stripe sandbox payment is checked returning to the app.
2. **Physical phone:** run `06`, section 6, on the moto g31 with vc13.
3. **PR 725** (D11) and **PR 726** (GST findings): approve to merge. PR 725 ships in the next
   build.
4. **Production:** `12-PRODUCTION-RUNBOOK.md`, each step with your approval.
5. Play Console items: `08-RELEASE-CHECKLIST.md` section B, `10-ANDROID-APP-LINKS.md`,
   `04-REVIEWER-ACCESS.md`.
