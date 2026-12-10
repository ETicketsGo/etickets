# Email: operational mailboxes and real-client testing (EMAIL-7)

Status 2026-12-10: **released to production (section 5); still not certified in any real client.**
The owner accepted that risk for this release.

Earlier status 2026-12-09 (late): **delivered on QA, not certified in any real client.** The 26 samples
reached the `email-test@` mailbox (SES Delivery for each), but no one has opened them in Gmail,
Outlook or Apple Mail. See section 4.

## 1. What is verified today (simulated, automated, in CI)

| Gate                     | What it proves                                                                                                                                                                                                                                                                                                                                                 | Where                                                                           |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Email certification spec | Every notification type x market x data variant, en and fr-CA, plus ops alerts and campaigns: doctype, lang, size under the 102 KB Gmail clip, no script/form/embed, no `javascript:`, image alt text, https/mailto links only, no `undefined`/`NaN`/`[object`/`{placeholder}`/`emails.*` key/raw JSON/"null", no empty slot before punctuation, clean subject | `apps/api/src/notifications/templates/email-certification.spec.ts` (unit tests) |
| Layout and contrast      | Each rendered email in Chromium at 320 px and 600 px, light and dark: no sideways scroll, no text under 12 px, WCAG AA contrast, buttons at least 40 px                                                                                                                                                                                                        | `npm run email:layout` (CI step "Email layout and contrast")                    |
| Coverage and routing     | Every send site is in the catalog with its recipients; every catalog entry passes a real address; dedupe keys                                                                                                                                                                                                                                                  | `notification-catalog.spec.ts`, `notification-routing.spec.ts`                  |
| Localization             | en and fr-CA carry the same keys and placeholders                                                                                                                                                                                                                                                                                                              | `packages/i18n` catalogue test                                                  |
| Privacy                  | Ops alert log lines and Sentry events carry only allowlisted ids and codes                                                                                                                                                                                                                                                                                     | `ops-alert.service.spec.ts`, `sentry-coverage.spec.ts`                          |

Each gate was checked by breaking it on purpose (low-contrast text, an `undefined` in an email, a
missing French key, an extra fact in Sentry) and seeing it fail.

**This is simulated rendering.** Chromium is not a mail client. Gmail strips `<style>` in some
views and rewrites dark mode, Outlook desktop renders with Word, Apple Mail has its own dark mode.
Only sending to those clients and looking at the result certifies them.

## 2. Operational mailboxes

The owner created all three as Microsoft 365 shared mailboxes on 2026-12-09.

| Address                     | Use                           | Reachable (evidence)                                                                            | Configured                                      |
| --------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `email-test@eticketsgo.com` | EMAIL-7 sample sends          | Yes: 26 SES Delivery events, 0 bounces, 2026-12-09 23:30 UTC                                    | QA `EMAIL_SAMPLE_ALLOWLIST` (api, worker)       |
| `qa-alerts@eticketsgo.com`  | QA `OPS_ALERT_EMAILS`         | Yes: real QA alert `[ETicketsGo QA] Payment Webhook Rejected (Razorpay) - OPS-JJMN39` delivered | QA `OPS_ALERT_EMAILS` (api, worker)             |
| `alerts@eticketsgo.com`     | Production `OPS_ALERT_EMAILS` | **Not verified**: nothing is sent there from QA (environment isolation)                         | Prepared only; production unchanged (gmail.com) |

"Reachable" means Microsoft 365 accepted the message for that mailbox. Whether it landed in Inbox
or Junk, and whether anyone can open the mailbox, is **not verified**: the agent has no access to
read these mailboxes (see section 4).

**Production change, prepared, not applied:** in the release window, before deploying api and
worker, run from `C:/etg-wt/prod-deploy-kit` with the PROD token:
`CONFIRM_OPS_RECIPIENT=PROD:alerts@eticketsgo.com node set-ops-alert-recipient.mjs PROD alerts@eticketsgo.com --apply`
(skipDeploys, so it redeploys nothing by itself). The dry run on 2026-12-09 showed api and worker
each on 1 gmail.com address. After the release, the first production alert's SES Delivery event
proves `alerts@` is reachable. Rollback: the api/worker deployment rollback restores the previous
variable snapshot.

## 3. Real-client test plan

**Set:** `SAMPLE_SET` in `apps/api/scripts/send-sample-emails.ts`, 26 messages covering every
distinct layout: customer and organizer emails in both markets and both languages, guest, sparse
data, long names, special characters, a notice without a button, money panels (payout, settlement,
dispute opened and closed, transfer failed), two campaigns, and the three ops alert shapes. Every
name is checked against the preview output by `send-sample-emails.spec.ts`.

**Send (QA only, refuses PRODUCTION):**

```
cd apps/api
npm run email:preview -- ../../.email-samples
EMAIL_SAMPLE_ALLOWLIST=email-test@eticketsgo.com APP_ENV=QA \
  npm run email:send-samples -- ../../.email-samples --to email-test@eticketsgo.com --send
```

**Clients, and what each one needs:**

| Client                                          | Free route                                                                                          | Needs from the founder                                            | Status             |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------ |
| Outlook (web, and Windows desktop if installed) | `email-test@` shared mailbox, opened in Outlook on the web; screenshots taken by browser automation | Create the shared mailbox; one sign-in for the automation browser | Not run            |
| Gmail (web)                                     | Any Gmail inbox the company already controls, added to the allowlist                                | Name an existing company Gmail inbox, or approve creating one     | Not run, no inbox  |
| Apple Mail (macOS/iOS)                          | Needs an Apple device or iCloud mail account                                                        | An Apple device with Mail, or approval of a paid preview service  | Not run, no device |

Paid preview services (Litmus, Email on Acid) cover all three but are not approved. Nothing is
bought and no account is created without approval.

**Pass rule per client:** all 26 messages in light and dark mode, with text readable, buttons
visible and tappable, no broken layout, and correct French. Record the screenshots in the launch
tracker. A client with no run stays **not verified**.

## 4. QA run, 2026-12-09

- QA api, worker and admin-web deployed at `a638b66a` (each deployment commit matches; `/api/health`
  build sha a638b66a; smoke test 14 passed, 0 failed). customer-web and organizer-web unchanged
  (0dc5946c): nothing in a638b66a changes them.
- The 26-message set sent to `email-test@` via QA SES: 26 accepted, 26 Delivery events, 0 bounces.
  The run first found only 24 samples: campaign previews had no `.txt`. Fixed in #757 (the set now
  refuses to run partial; CI dry-runs it).
- The three ops samples carry `[ETicketsGo PRODUCTION]` because previews render the production
  prefix; they went only to `email-test@`. The live QA alert carried `[ETicketsGo QA]`.
- Simulated rendering (Chromium, 320 and 600 px, light and dark): 407 messages, 0 problems.

| Client     | Result           | Blocker                                                                                                                                                                                                                                         |
| ---------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Outlook    | **Not verified** | The agent cannot open `email-test@`: no browser automation or computer use in its session, classic Outlook has no profile on this machine, no Graph or Exchange access. Needs one of those with an account that has Full Access to the mailbox. |
| Gmail      | **Not verified** | No company Gmail inbox exists. The only Gmail address in use is a personal one, not authorized for testing.                                                                                                                                     |
| Apple Mail | **Not verified** | No Apple device or iCloud account available; no paid preview service approved.                                                                                                                                                                  |

## 5. Production release, 2026-12-10 (owner-authorized)

| Service       | Deployment                             | Commit     | Rollback target                                   |
| ------------- | -------------------------------------- | ---------- | ------------------------------------------------- |
| api           | `f4907a14-0ad7-48c9-b120-5fd11e628b8c` | `a638b66a` | `156f0b7f-cd70-4305-bf72-5021b1258c79` (53af86a6) |
| worker        | `830a2bd8-d7a9-4f2b-be89-7e56b78ebee2` | `a638b66a` | `ecff300d-d460-4d3e-8967-b6868fcdcd6c` (53af86a6) |
| admin-web     | `d7e97133-85db-4bd7-a58b-745433991519` | `a638b66a` | `207e241d-bedb-4478-abd1-536c71d86574` (0dc5946c) |
| customer-web  | unchanged                              | `0dc5946c` | -                                                 |
| organizer-web | unchanged                              | `0dc5946c` | -                                                 |

Rollback: `rollback.mjs PROD <svc> <deploymentId> <commit8>` with `CONFIRM_PROD_ROLLBACK=<svc>@<deploymentId>`.
It restores the old image and the old variable snapshot (alerts back to the previous recipient
only), so a rollback never leaves alerts without a recipient.

**Before:** CI on a638b66a run 48294244491 success; no migrations (167 found, none pending); main
2e29990a differs from a638b66a only in test scripts, CI and docs; triggers off; rollback=true on
all three targets; verified backup `etg-production-predeploy-2026-12-10T01-25-26Z.dump` (147 tables

- 2 facts match, sha256 `61aebac871a60941`, copy off the volume matches).

**Alert recipients:** production `OPS_ALERT_EMAILS` on api and worker = `alerts@eticketsgo.com` +
the previous recipient (`--keep-current`, skipDeploys, no deployment started); boot log "Ops alerts:
2 recipient(s)". QA = `qa-alerts@` only; `email-test@` only in QA `EMAIL_SAMPLE_ALLOWLIST`; UAT
sends no email (log transport). Senders unchanged (`tickets@`, marketing `updates@`), SES
configuration set `eticketsgo-prod`, dedicated SES key.

**After (2026-12-10 ~01:36 UTC):** all three SUCCESS at a638b66a; `/api/health` sha a638b66a,
`/api/ready` database and redis up; www 200, apex 301, admin and organizer 200; public events 200;
anonymous metrics 401. api 0 errors (npm notices only), worker 0 errors. Queues: 7, 22 repeatable
jobs (same as before), 0 failed, 0 waiting. Booking 51, Payment 48, Refund 2, Notification 476,
Payout 1: unchanged from the backup. 0 duplicate notification dedupe keys in 24 h.

**Not verified after release:** no email has been sent in production since the deploy, so a
post-release SES send, the India/USA formatting of a real production email, and delivery to
`alerts@` wait for the first natural message (the 24 h before the release: 2 SES sends, 2
deliveries). India and USA formatting are covered by the certification spec and previews at
a638b66a (simulated). Real clients, Inbox vs Junk and mailbox permissions: NOT VERIFIED.
