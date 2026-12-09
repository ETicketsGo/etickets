import * as fs from 'node:fs';
import * as path from 'node:path';
import { LEGAL_ENTITIES, NotificationType } from '@eticketsgo/shared-types';
import { NotificationTemplateService } from '../src/notifications/templates/notification-template.service';
import { buildEmailView } from '../src/notifications/templates/email-view';
import { escapeHtml, renderEmailHtml } from '../src/notifications/templates/email-html';
import {
  CAMPAIGN_TEMPLATES,
  TEMPLATE_KEYS,
  templateStart,
} from '../src/campaigns/campaign-content';
import { renderCampaignEmail } from '../src/campaigns/campaign-email';
import {
  OPS_ALERT_COPY,
  renderOpsAlert,
  type OpsAlertPeople,
  type StaffPerson,
} from '../src/ops/alerts/ops-alert-render';
import {
  redactForOps,
  type OpsAlert,
  type OpsAlertKind,
} from '../src/ops/alerts/ops-alert.service';
import {
  adminAccessChangedAlert,
  adminMfaLockoutAlert,
  captureNotAppliedAlert,
  confirmationFailedAlert,
  loginBackoffBurstAlert,
  refreshTokenReuseAlert,
  webhookSignatureAlert,
} from '../src/ops/alerts/ops-alert-messages';
import {
  MONEY_OR_TIME_TYPES,
  STAGE_VARIANTS,
  longNames,
  payloadsFor,
  sparse,
  specialCharacters,
} from '../src/notifications/templates/email-fixtures';

/**
 * Writes every email to disk, in every language, so a person can look at them.
 *
 *   npm run email:preview            (writes to .email-preview/)
 *   npm run email:preview -- /tmp/x  (or anywhere else)
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
 * A mail template is the one piece of this platform that is never seen during development:
 * it is composed on a server, handed to a provider and rendered in somebody else's client.
 * The first render of this layout came out in Times New Roman, and no test would ever have
 * said so - the HTML was valid, every assertion passed, and it simply had no font-family.
 *
 * So: no sending, no provider, no account. It renders the same functions the worker calls
 * and leaves the files in a folder to be opened in a browser. Reviewing a change to the
 * layout means looking at it, which is the only way this class of defect is ever found.
 */
const OUT = path.resolve(process.argv[2] ?? path.join(__dirname, '..', '.email-preview'));

/**
 * Every notification type, in every shape worth looking at, from the shared fixtures:
 *
 *  - `india` and `usa`: the market changes the currency, the time zone and the company.
 *    The USA variant is written only for types that show money or a time.
 *  - a name for each stage or kind a type has (cash sale, refund processing, grace period).
 *  - `long-names`: an 80+ character event name and a long organizer name.
 *  - `sparse`: every optional field the producer might leave out, left out.
 *  - `special-chars`: markup, quotes, an ampersand, Telugu and an emoji where names go.
 *
 * File names name the variant, so `en-PAYMENT_FAILED-usa.html` is what it says.
 */
type Case = [NotificationType, Record<string, unknown>, string];

const CASES: Case[] = [];
const india = payloadsFor('IN');
const usa = payloadsFor('US');
for (const type of Object.values(NotificationType)) {
  CASES.push([type, india[type], `${type}-india`]);
  if (MONEY_OR_TIME_TYPES.has(type)) CASES.push([type, usa[type], `${type}-usa`]);
  for (const [name, transform] of [
    ['long-names', longNames],
    ['sparse', sparse],
    ['special-chars', specialCharacters],
  ] as const) {
    const changed = transform(india[type]);
    if (JSON.stringify(changed) !== JSON.stringify(india[type])) {
      CASES.push([type, changed, `${type}-${name}`]);
    }
  }
}
for (const [type, label, overrides] of STAGE_VARIANTS) {
  CASES.push([type, { ...india[type], ...overrides }, `${type}-${label}`]);
}
// A guest's confirmation carries the no-account access link instead of the account page.
CASES.push([
  NotificationType.BOOKING_CONFIRMED,
  {
    ...india[NotificationType.BOOKING_CONFIRMED],
    linkTo: 'GUEST',
    link: 'https://qa.eticketsgo.com/booking/access/abc',
  },
  'BOOKING_CONFIRMED-guest',
]);

const HELP = 'https://qa.eticketsgo.com/help';
const templates = new NotificationTemplateService();

fs.mkdirSync(OUT, { recursive: true });
const index: string[] = [];

for (const locale of ['en', 'fr-CA'] as const) {
  for (const [type, payload, label] of CASES) {
    const rendered = templates.render(type, locale, payload);
    const html = renderEmailHtml(
      buildEmailView({
        type,
        locale,
        subject: rendered.subject,
        body: rendered.body,
        payload,
        helpUrl: HELP,
      }),
    );
    const name = `${locale}-${label}.html`;
    fs.writeFileSync(path.join(OUT, name), html);
    // The text part, as the email channel sends it beside the HTML (send-sample-emails reads it).
    fs.writeFileSync(
      path.join(OUT, `${locale}-${label}.txt`),
      `Subject: ${rendered.subject}\n\n${rendered.body}\n`,
    );
    index.push(
      `<li><a href="${name}">${locale} &middot; ${label}</a><br /><span style="color:#6b7280">${escapeHtml(rendered.subject)}</span></li>`,
    );
  }
}

/*
  Organizer campaign templates: the same renderer the campaign worker calls, with a sample
  event and organizer. Links are shown as their targets; a real send routes them through the
  click tracker.
*/
const SAMPLE_EVENT = {
  id: 'evt_sample',
  title: 'Ilakathamafiliya',
};
for (const locale of ['en', 'fr-CA'] as const) {
  for (const key of TEMPLATE_KEYS) {
    const start = templateStart(
      key,
      {
        event: CAMPAIGN_TEMPLATES[key].needsEvent ? SAMPLE_EVENT : null,
        organizer: 'Vijayawada Live',
      },
      locale,
    );
    const { html } = renderCampaignEmail({
      locale,
      subject: start.subject,
      previewText: start.previewText,
      blocks: start.content.blocks,
      purpose: start.purpose,
      organizer: { name: 'Vijayawada Live', logoUrl: null },
      mainEventImageUrl: null,
      events: {
        [SAMPLE_EVENT.id]: {
          title: SAMPLE_EVENT.title,
          when: 'Tue 29 Sept 2026, 9:00 pm IST',
          venue: 'Siddhartha Auditorium, Vijayawada',
          imageUrl: null,
          bookUrl: 'https://qa.eticketsgo.com/events/ilakathamafiliya',
        },
      },
      link: (target) => target,
      unsubscribeUrl: 'https://qa.eticketsgo.com/unsubscribe/sample',
      unsubscribeAllUrl: 'https://qa.eticketsgo.com/unsubscribe/sample?scope=all',
      platform: {
        legalName: LEGAL_ENTITIES.IN.legalName,
        country: LEGAL_ENTITIES.IN.country,
        postalAddress: null,
      },
    });
    const name = `${locale}-CAMPAIGN-${key}.html`;
    fs.writeFileSync(path.join(OUT, name), html);
    index.push(
      `<li><a href="${name}">${locale} &middot; campaign &middot; ${key}</a><br /><span style="color:#6b7280">${start.subject}</span></li>`,
    );
  }
}

/*
  Ops and security alerts (ops-alert-render.ts): every kind, plus the staff-access variants the
  owner asked for. Synthetic people and ids; the .txt beside each is the plain-text part.
*/
const STAFF: StaffPerson = {
  name: 'Asha Rao',
  email: 'asha.rao@eticketsgo.test',
  superAdmin: false,
  staff: true,
  suspended: false,
  duties: ['BOOKING_READ', 'REFUND_REVIEW', 'SUPPORT_MANAGE'],
};
const OWNER: StaffPerson = {
  name: 'Srinivas Owner',
  email: 'owner@eticketsgo.test',
  superAdmin: true,
  staff: true,
  suspended: false,
  duties: [],
};
const LONG: StaffPerson = {
  ...STAFF,
  name: "Venkata Lakshmi Narasimha Subrahmanya O'Brien-Chakravarthy <Ops & Finance>",
  email: 'venkata.lakshmi.narasimha.subrahmanya.chakravarthy@eticketsgo-operations.test',
  duties: [
    'BOOKING_READ',
    'FINANCE_READ',
    'PAYOUT_MANAGE',
    'BANK_VERIFY',
    'REFUND_APPROVE',
    'ADMIN_MANAGE',
    'CRM_MANAGER',
  ],
};
const ALERTS: [string, OpsAlert, OpsAlertPeople | null, string][] = [
  [
    'STAFF-ACCESS-GRANTED',
    {
      ...adminAccessChangedAlert({
        action: 'ADMIN_ROLE_GRANTED',
        actorUserId: 'usr_owner01',
        targetUserId: 'usr_staff01',
        reason: 'Covering refunds over the holidays',
      }),
    },
    { subject: STAFF, actor: OWNER },
    'PRODUCTION',
  ],
  [
    'STAFF-ACCESS-GRANTED-no-lookup',
    adminAccessChangedAlert({
      action: 'ADMIN_ROLE_GRANTED',
      actorUserId: 'usr_owner01',
      targetUserId: 'usr_staff01',
    }),
    null,
    'QA',
  ],
  [
    'STAFF-ACCESS-REMOVED',
    adminAccessChangedAlert({
      action: 'ADMIN_ROLE_REVOKED',
      actorUserId: 'usr_owner01',
      targetUserId: 'usr_staff01',
    }),
    { subject: { ...STAFF, staff: false, duties: [] }, actor: OWNER },
    'PRODUCTION',
  ],
  [
    'STAFF-DUTIES-CHANGED-long-names',
    adminAccessChangedAlert({
      action: 'ADMIN_PERMISSIONS_CHANGED',
      actorUserId: 'usr_owner01',
      targetUserId: 'usr_staff02',
      added: ['ADMIN_MANAGE', 'REFUND_APPROVE'],
      removed: ['REFUND_REVIEW'],
      reason: 'Finance lead from 1 Jan; see ticket "OPS-41" <urgent>',
    }),
    { subject: LONG, actor: OWNER },
    'PRODUCTION',
  ],
  [
    'STAFF-ACCOUNT-SUSPENDED',
    adminAccessChangedAlert({
      action: 'USER_SUSPENDED',
      actorUserId: 'usr_owner01',
      targetUserId: 'usr_staff01',
      reason: 'Laptop reported stolen',
    }),
    { subject: { ...STAFF, suspended: true }, actor: OWNER },
    'PRODUCTION',
  ],
  [
    'STAFF-ACCOUNT-REINSTATED',
    adminAccessChangedAlert({
      action: 'USER_REINSTATED',
      actorUserId: 'usr_owner01',
      targetUserId: 'usr_staff01',
    }),
    { subject: STAFF, actor: OWNER },
    'PRODUCTION',
  ],
  [
    'STAFF-ACCOUNT-LOCKED',
    adminMfaLockoutAlert({ userId: 'usr_staff01', minutes: 15 }),
    { subject: STAFF },
    'PRODUCTION',
  ],
  ['POSSIBLE-STOLEN-SESSION', refreshTokenReuseAlert({ userId: 'usr_cust77' }), null, 'PRODUCTION'],
  [
    'PASSWORD-GUESSING',
    loginBackoffBurstAlert({
      accounts: 37,
      threshold: 20,
      windowMinutes: 10,
      windowStartUtc: '2026-12-08T14:00:00Z',
    }),
    null,
    'PRODUCTION',
  ],
  ['WEBHOOK-REJECTED', webhookSignatureAlert('razorpay', 'evt_Qx81', 812), null, 'PRODUCTION'],
  [
    'CAPTURE-NOT-APPLIED',
    captureNotAppliedAlert({
      bookingId: 'bkg_9f2',
      paymentId: 'pmt_51',
      provider: 'razorpay',
      providerRef: 'pay_Qx81',
      amountMinor: 51918,
      currency: 'INR',
      bookingStatus: 'EXPIRED',
      duplicate: false,
    }),
    null,
    'PRODUCTION',
  ],
  [
    'CONFIRMATION-FAILED',
    confirmationFailedAlert({
      bookingId: 'bkg_9f2',
      providerRef: 'cs_test_a1',
      amountMinor: 4500,
      error: new Error('seat lock lost'),
    }),
    null,
    'PRODUCTION',
  ],
];
const covered = new Set(ALERTS.map(([, a]) => a.kind));
for (const kind of Object.keys(OPS_ALERT_COPY) as OpsAlertKind[]) {
  if (covered.has(kind)) continue;
  ALERTS.push([
    kind,
    {
      kind,
      key: 'sample',
      summary: `Sample: ${OPS_ALERT_COPY[kind].title.toLowerCase()}`,
      facts: { bookingId: 'bkg_9f2', amountMinor: 250000, currency: 'USD', state: 'NEEDS_REVIEW' },
      where: 'Synthetic preview. The real alert says here exactly where to look first.',
    },
    null,
    'PRODUCTION',
  ]);
}
for (const [label, alert, people, env] of ALERTS) {
  const out = renderOpsAlert({
    alert,
    count: label === 'PASSWORD-GUESSING' ? 4 : 1,
    at: '2026-12-08T14:05:00.000Z',
    appEnv: env,
    people,
    consoleUrl: `https://admin.qa.eticketsgo.com${OPS_ALERT_COPY[alert.kind].consolePath}`,
    redact: redactForOps,
  });
  const name = `ops-${label}.html`;
  fs.writeFileSync(path.join(OUT, name), out.html);
  fs.writeFileSync(path.join(OUT, `ops-${label}.txt`), `Subject: ${out.subject}\n\n${out.body}\n`);
  index.push(
    `<li><a href="${name}">ops &middot; ${label}</a> (<a href="ops-${label}.txt">text</a>)<br /><span style="color:#6b7280">${out.subject.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</span></li>`,
  );
}

fs.writeFileSync(
  path.join(OUT, 'index.html'),
  `<!doctype html><meta charset="utf-8" /><title>Email previews</title>
   <body style="font:15px -apple-system,Segoe UI,Roboto,sans-serif;padding:28px;max-width:720px;">
   <h1>Email previews</h1>
   <p style="color:#6b7280">Rendered from the same functions the worker calls. Nothing was sent.</p>
   <ul style="line-height:1.9">${index.join('')}</ul>`,
);

console.log(`${index.length} emails written to ${OUT}`);
