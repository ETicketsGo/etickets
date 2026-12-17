import * as fs from 'node:fs';
import * as path from 'node:path';
import { LEGAL_ENTITIES, NotificationType } from '@eticketsgo/shared-types';
import { NotificationTemplateService } from '../src/notifications/templates/notification-template.service';
import { buildEmailView } from '../src/notifications/templates/email-view';
import { escapeHtml, renderEmailHtml } from '../src/notifications/templates/email-html';
import { renderEmailText } from '../src/notifications/templates/email-text';
import {
  CAMPAIGN_TEMPLATES,
  TEMPLATE_KEYS,
  templateStart,
} from '../src/campaigns/campaign-content';
import { renderCampaignEmail } from '../src/campaigns/campaign-email';
import {
  OPS_ALERT_COPY,
  heldBackSummaryAlert,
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
  discrepancyOpenedAlert,
  expiryFoundCaptureAlert,
  lateCaptureAttentionAlert,
  loginBackoffBurstAlert,
  notificationFailedAlert,
  otpSmsBudgetAlert,
  pilotAutoPausedAlert,
  refreshTokenReuseAlert,
  webhookDeadLetteredAlert,
  webhookSignatureAlert,
} from '../src/ops/alerts/ops-alert-messages';
import {
  evaluateBackupProblems,
  recoveredAlert,
  unhealthyAlert,
} from '../src/ops/backup-alert.service';
import { stuckPaymentAlert } from '../src/payments/recovery/stuck-payment-reconciliation.service';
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
    const view = buildEmailView({
      type,
      locale,
      subject: rendered.subject,
      body: rendered.body,
      payload,
      helpUrl: HELP,
    });
    const html = renderEmailHtml(view);
    const name = `${locale}-${label}.html`;
    fs.writeFileSync(path.join(OUT, name), html);
    // The text part, as the email channel sends it beside the HTML (send-sample-emails reads it).
    fs.writeFileSync(
      path.join(OUT, `${locale}-${label}.txt`),
      `Subject: ${rendered.subject}\n\n${renderEmailText(view)}`,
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
    const { html, text } = renderCampaignEmail({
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
    // The text part, headed by its subject like every other preview: send-sample-emails reads it.
    fs.writeFileSync(
      path.join(OUT, name.replace(/\.html$/, '.txt')),
      `Subject: ${start.subject}\n\n${text}`,
    );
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
        reasonRecorded: true,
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
      reasonRecorded: true,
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
      reasonRecorded: true,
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
/*
  The rest of the kinds, each from the builder its producer calls (or, where the producer builds
  the alert inline, the same shape with realistic values). No kind is previewed from a generic
  placeholder: a kind missing here stops the script.
*/
const T0 = new Date('2026-12-08T14:05:00.000Z');
const hoursAgo = (h: number) => new Date(T0.getTime() - h * 3_600_000);
ALERTS.push(
  [
    'EXPIRY-FOUND-CAPTURE',
    expiryFoundCaptureAlert({
      bookingId: 'bkg_7h2k',
      provider: 'razorpay',
      providerOrderId: 'order_Qx90aB',
      providerRef: 'pay_Qx90aB',
      amountMinor: 129900,
      currency: 'INR',
      outcome: 'recovered',
    }),
    null,
    'PRODUCTION',
  ],
  [
    'EXPIRY-FOUND-CAPTURE-recovery-failed',
    expiryFoundCaptureAlert({
      bookingId: 'bkg_7h2k',
      provider: 'razorpay',
      providerOrderId: 'order_Qx90aB',
      providerRef: 'pay_Qx90aB',
      amountMinor: 129900,
      currency: 'INR',
      outcome: 'recovery_failed',
      errorCode: 'SEATS_RELEASED',
    }),
    null,
    'PRODUCTION',
  ],
  [
    'LATE-CAPTURE-ATTENTION',
    lateCaptureAttentionAlert({
      lateCaptureId: 'lc_31',
      bookingId: 'bkg_7h2k',
      provider: 'razorpay',
      providerPaymentId: 'pay_Qx91cD',
      amountMinor: 129900,
      currency: 'INR',
      state: 'REFUND_DELAYED',
      reason: 'REFUND_PENDING_72H',
    }),
    null,
    'PRODUCTION',
  ],
  [
    'PAYMENT-RECONCILIATION',
    stuckPaymentAlert({
      checkedAt: '2026-12-08T02:30:00.000Z',
      examined: 41,
      counts: { CAPTURED_NOT_RECORDED: 1, PROVIDER_FAILED_LOCAL_PENDING: 2, AGREES: 38 },
      rows: [
        {
          finding: 'CAPTURED_NOT_RECORDED',
          bookingId: 'bkg_5m1q',
          provider: 'razorpay',
          providerOrderId: 'order_Qy12eF',
          amountMinor: 59900,
          currency: 'INR',
        },
        {
          finding: 'PROVIDER_FAILED_LOCAL_PENDING',
          bookingId: 'bkg_5m1r',
          provider: 'stripe',
          providerOrderId: 'cs_live_a1b2',
          amountMinor: 4500,
          currency: 'USD',
        },
      ],
    } as never),
    null,
    'PRODUCTION',
  ],
  [
    'FINANCE-DISCREPANCY-OPENED',
    discrepancyOpenedAlert({
      discrepancyId: 'disc_8q2',
      type: 'AMOUNT_MISMATCH',
      provider: 'razorpay',
      entityRef: 'pay_Qx92gH',
      amountMinor: 129900,
      currency: 'INR',
      env: 'live',
      detail: 'Provider captured 1299.00 INR; the booking total is 1199.00 INR.',
    }),
    null,
    'PRODUCTION',
  ],
  [
    'WEBHOOK-DEAD-LETTERED',
    webhookDeadLetteredAlert({
      provider: 'stripe',
      webhookEventId: 'whe_8c4',
      providerEventId: 'evt_1QaZ9x',
      eventType: 'charge.refunded',
      attempts: 6,
    }),
    null,
    'PRODUCTION',
  ],
  [
    'NOTIFICATION-FAILED',
    notificationFailedAlert({
      notificationId: 'ntf_44r',
      type: 'BOOKING_CONFIRMED',
      channel: 'email',
      failureClass: 'BOUNCED',
      attempts: 3,
      permanent: true,
    }),
    null,
    'PRODUCTION',
  ],
  [
    'PILOT-AUTO-PAUSED',
    pilotAutoPausedAlert({
      trigger: 'CONFIRMATION_FAILED_AFTER_PAYMENT',
      eventIds: ['evt_ilaka01', 'evt_jazz02'],
      bookingId: 'bkg_9f2',
      sourceKind: 'CONFIRMATION_FAILED_AFTER_PAYMENT',
    }),
    null,
    'PRODUCTION',
  ],
  [
    'SIGN-IN-SMS-BUDGET',
    otpSmsBudgetAlert({
      phase: 'tripped',
      scope: 'IN',
      sentToday: 500,
      dailyLimit: 500,
      warnPercent: 80,
      dayUtc: '2026-12-08',
    }),
    null,
    'PRODUCTION',
  ],
  [
    'PLAN-PRICE-MISMATCH',
    {
      kind: 'BILLING_PRICE_MISMATCH',
      key: 'live',
      summary: '2 plan price(s) differ from their Stripe price (live mode)',
      facts: {
        mode: 'live',
        mismatches: 2,
        prices: 'PRO/US/month: amount; PRO/CA/year: amount+currency',
        effect:
          'Nothing was changed. The admin catalogue stays authoritative; a checkout for a ' +
          'price whose amount differs is refused when it is paid.',
      },
      where:
        'Admin console, Billing, Plans and prices. Audit log action ' +
        'BILLING_PRICE_PROVIDER_MISMATCH names each price and what differs. Fix the price in ' +
        'Stripe, or point the catalogue price at a new Stripe price.',
    },
    null,
    'PRODUCTION',
  ],
  [
    'SOLE-OPERATOR-PAYOUT',
    {
      kind: 'SOLE_OPERATOR_PAYOUT',
      key: 'po_3k8',
      summary: 'A payout was recorded paid under sole-operator controls',
      facts: {
        payoutId: 'po_3k8',
        organizationId: 'org_vjl01',
        currency: 'INR',
        netMinor: 553500,
        accountVersion: 2,
        verifiedAt: '2026-12-05T09:12:00.000Z',
        ownerConfirmedAt: '2026-12-06T10:02:00.000Z',
        verificationMethod: 'PENNY_DROP',
      },
      where: 'Admin > Payouts (row marked Sole operator); audit PAYOUT_PAID_SOLE_OPERATOR',
    },
    null,
    'PRODUCTION',
  ],
  [
    'PAYOUT-ACCOUNT-DISPUTED',
    {
      kind: 'PAYOUT_ACCOUNT_DISPUTED',
      key: 'pa_77:3',
      summary: 'An organizer disputed a payout bank account; payouts into it are held',
      facts: {
        accountId: 'pa_77',
        organizationId: 'org_vjl01',
        currency: 'INR',
        version: 3,
        wasVerified: true,
      },
      where: 'Admin > Payouts > Bank accounts; audit PAYOUT_ACCOUNT_DISPUTED',
    },
    null,
    'PRODUCTION',
  ],
  [
    'EXTERNAL-PAYOUT-RECORDED',
    {
      kind: 'EXTERNAL_PAYOUT_RECORDED',
      key: 'po_3k9',
      summary: 'A payment made outside the console was recorded against an organizer',
      facts: {
        payoutId: 'po_3k9',
        organizationId: 'org_vjl01',
        currency: 'INR',
        netMinor: 4875000,
        method: 'UPI',
        fundingSource: 'COMPANY_ACCOUNT',
        providerPendingMinor: 0,
      },
      where: 'Admin > Payouts (row marked Paid outside); audit PAYOUT_RECORDED_EXTERNAL',
    },
    null,
    'PRODUCTION',
  ],
  [
    'BACKUP-UNHEALTHY',
    unhealthyAlert(
      evaluateBackupProblems(
        {
          localOk: { createdAt: hoursAgo(31), metadata: null },
          localFailed: { createdAt: hoursAgo(7), metadata: { reason: 'PG_DUMP_EXIT_1' } },
          offsiteOk: { createdAt: hoursAgo(31), metadata: null },
          offsiteFailed: { createdAt: hoursAgo(7), metadata: { reason: 'R2_403' } },
        } as never,
        T0,
        { offsiteConfigured: true, required: true },
      ),
      false,
      null,
    ),
    null,
    'PRODUCTION',
  ],
  [
    'BACKUP-RECOVERED',
    recoveredAlert(
      { raised: true, signature: 'LOCAL_FAILED+OFFSITE_FAILED', at: hoursAgo(7) },
      {
        localOk: { createdAt: hoursAgo(1), metadata: null },
        localFailed: null,
        offsiteOk: { createdAt: hoursAgo(1), metadata: null },
        offsiteFailed: null,
      } as never,
      T0,
    ),
    null,
    'PRODUCTION',
  ],
  [
    'REDIS-FOREIGN-NAMESPACE',
    {
      kind: 'REDIS_FOREIGN_NAMESPACE',
      key: 'etg:qa',
      summary: 'PRODUCTION Redis holds keys from another environment (etg:qa)',
      facts: {
        environment: 'PRODUCTION',
        ownNamespace: 'etg:production',
        foreignNamespaces: 'etg:qa (212 keys)',
        scannedKeys: 18452,
        scanComplete: 'yes',
      },
      where:
        'A process here once ran, or is running, with the wrong APP_ENV. Check every service ' +
        'in this environment for APP_ENV and the Redis it points at, and the Redis CLIENT LIST. ' +
        'Nothing was deleted: remove leftovers key by key after review (RUNBOOKS: "Keys from ' +
        'another environment in Redis").',
    },
    null,
    'PRODUCTION',
  ],
  [
    'CANCELLATION-REFUND-STALE',
    {
      kind: 'CANCELLATION_REFUND_STALE',
      key: 'cancellation-refunds-stale',
      summary: '3 refund(s) of cancelled shows are still unpaid after 48 hours',
      facts: {
        count: 3,
        oldestRefundId: 'cmrefd0000000000000000002',
        oldestStatus: 'REQUESTED',
        oldestWaitingHours: 51,
        organizationId: 'cmorg00000000000000000001',
        effect: 'The buyers of a cancelled show have not had their money back yet.',
      },
      where:
        'Admin console, Refunds & disputes > Refunds (REFUND_APPROVE, recent MFA): approve the ' +
        'requested ones, retry the failed ones. A buyer gets 100% back in every cancellation.',
    },
    null,
    'PRODUCTION',
  ],
  [
    'PLATFORM-PAYOUT-ATTENTION',
    {
      kind: 'PLATFORM_PAYOUT_ATTENTION',
      key: 'cmppay0000000000000000001',
      summary: 'ETicketsGo earnings payout failed (USD 218.52)',
      facts: {
        platformPayoutId: 'cmppay0000000000000000001',
        currency: 'usd',
        amountMinor: 21852,
        failureCode: 'account_closed',
      },
      where:
        'Admin > Finance reconciliation > Money position (recent earnings payouts), and Stripe ' +
        'Dashboard > Balance > Payouts. Organizer money is not affected. The next daily run pays ' +
        'the company funds again once the cause (usually the bank account) is fixed.',
    },
    null,
    'PRODUCTION',
  ],
  [
    'CANCELLATION-COST-PENDING',
    {
      kind: 'CANCELLATION_COST_PENDING',
      key: 'cmcost0000000000000000001',
      summary: "A cancellation processing cost has waited 26 h for the provider's fee",
      facts: {
        costId: 'cmcost0000000000000000001',
        bookingId: 'cmbook0000000000000000001',
        refundId: 'cmrefd0000000000000000001',
        organizationId: 'cmorg00000000000000000001',
        provider: 'razorpay',
        currency: 'INR',
        attempts: 7,
        reason: 'Razorpay has two captured payments on this order; a person must decide.',
        effect: 'The booking is held out of payouts until the cost is known, entered or waived.',
      },
      where:
        'Admin console, Payouts & reconciliation > Cancellation costs (FINANCE_RESOLVE, recent ' +
        "MFA): decide who bears it, enter the provider dashboard's fee with its reference, or waive it.",
    },
    null,
    'PRODUCTION',
  ],
);
const covered = new Set(ALERTS.map(([, a]) => a.kind));
const missing = (Object.keys(OPS_ALERT_COPY) as OpsAlertKind[]).filter((k) => !covered.has(k));
if (missing.length) {
  throw new Error(`No realistic preview for ops alert kind(s): ${missing.join(', ')}`);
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
  writeOps(label, out);
}

/*
  A flood of staff access changes (ops-alert-render.ts, EVERY_OCCURRENCE_CAP): the email that
  reaches the ceiling, a grant past it (always sent, with the held-back count) and the
  end-of-window summary. Rendered so the layout check covers the escalated states too.
*/
const FLOOD: [string, Partial<Parameters<typeof renderOpsAlert>[0]> & { alert: OpsAlert }][] = [
  [
    'STAFF-ACCESS-CEILING',
    {
      alert: adminAccessChangedAlert({
        action: 'ADMIN_ROLE_REVOKED',
        actorUserId: 'usr_owner01',
        targetUserId: 'usr_staff01',
      }),
      ceilingReached: true,
    },
  ],
  [
    'STAFF-ACCESS-GRANTED-past-ceiling',
    {
      alert: adminAccessChangedAlert({
        action: 'ADMIN_ROLE_GRANTED',
        actorUserId: 'usr_owner01',
        targetUserId: 'usr_staff01',
      }),
      pastCeiling: true,
      heldBack: 4,
    },
  ],
  [
    'STAFF-ACCESS-HELD-BACK-SUMMARY',
    { alert: heldBackSummaryAlert('ADMIN_ACCESS_CHANGED', 3), heldBack: 3 },
  ],
];
for (const [label, input] of FLOOD) {
  const out = renderOpsAlert({
    count: 1,
    at: '2026-12-08T14:05:00.000Z',
    appEnv: 'PRODUCTION',
    people: null,
    consoleUrl: `https://admin.qa.eticketsgo.com${OPS_ALERT_COPY[input.alert.kind].consolePath}`,
    redact: redactForOps,
    ...input,
  });
  writeOps(label, out);
}

function writeOps(label: string, out: { subject: string; body: string; html: string }) {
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
