# Email: operational mailboxes and real-client testing (EMAIL-7)

Status 2026-12-09: **prepared, not done.** Nothing here has been sent to a real mail client yet.
Every email passes the simulated checks below; no email has been certified in Gmail, Outlook or
Apple Mail.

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

## 2. Operational mailboxes (proposed, not verified)

Mail for `eticketsgo.com` is hosted on Microsoft 365 (MX `eticketsgo-com.mail.protection.outlook.com`,
SPF `include:spf.protection.outlook.com -all`, DMARC `p=quarantine`). Checked by public DNS lookup
only. Whether these addresses already exist, and who owns them, needs the Microsoft 365 admin
center: **not verified.**

| Proposed address            | Use                            | Suggested type |
| --------------------------- | ------------------------------ | -------------- |
| `alerts@eticketsgo.com`     | Production `OPS_ALERT_EMAILS`  | Shared mailbox |
| `qa-alerts@eticketsgo.com`  | QA `OPS_ALERT_EMAILS`          | Shared mailbox |
| `email-test@eticketsgo.com` | EMAIL-7 sample sends (Outlook) | Shared mailbox |

Microsoft 365 shared mailboxes need no licence up to 50 GB, so these cost nothing extra. Today QA and
production send ops alerts to the same single personal mailbox; nothing is changed until the new
mailboxes exist and receive a test message. Production recipient configuration is unchanged.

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
