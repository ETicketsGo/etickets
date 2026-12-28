import { createHash, randomUUID } from 'crypto';
import { dutyLabel } from '@eticketsgo/shared-types';
import {
  renderEmailHtml,
  type EmailRow,
  type EmailTone,
  type EmailView,
} from '../../notifications/templates/email-html';
import type { OpsAlert, OpsAlertFact, OpsAlertKind } from './ops-alert-types';
import { redactProse } from './ops-redact';

/**
 * What an ops or security alert email says, for every alert kind: a title a person would use,
 * how serious it is, whether anybody has to act, and where in the admin console to go.
 *
 * ── WHY ────────────────────────────────────────────────────────────────────────────
 * The alerts were plain text with the alert code as the headline ("ADMIN_ACCESS_CHANGED"),
 * account ids instead of people, and a bare UTC time (owner review, 2026-12-08). Whoever opens
 * one on a phone must see in two seconds what happened, how bad it is and whether to act. The
 * codes and ids are still there, in the "Technical reference" at the end, for the person who
 * investigates.
 *
 * Pure: no I/O. OpsAlertService looks up the people and the console link, then calls this.
 * docs/design/EMAIL-DESIGN-SYSTEM.md, "Ops and security alerts", has the rules.
 */

export type OpsAlertSeverity = 'critical' | 'high' | 'medium' | 'info';
export type OpsAlertCategory = 'Security' | 'Payments' | 'Payouts' | 'Operations' | 'Billing';
/** Whether a person must act: now, today, only if the change was not expected, or never. */
export type OpsAlertAction = 'now' | 'today' | 'if-unexpected' | 'none';

export interface OpsAlertCopy {
  title: string;
  severity: OpsAlertSeverity;
  category: OpsAlertCategory;
  action: OpsAlertAction;
  /** Admin console page for the button, with a leading slash. */
  consolePath: string;
  consoleLabel: string;
}

/** Every kind has an entry: the compiler refuses a new kind until it has words here. */
export const OPS_ALERT_COPY: Record<OpsAlertKind, OpsAlertCopy> = {
  WEBHOOK_SIGNATURE_REJECTED: {
    title: 'Payment Webhook Rejected',
    severity: 'critical',
    category: 'Payments',
    action: 'now',
    consolePath: '/admin/payments',
    consoleLabel: 'Open payments',
  },
  CAPTURE_NOT_APPLIED: {
    title: 'Payment Captured but Not Applied',
    severity: 'critical',
    category: 'Payments',
    action: 'now',
    consolePath: '/admin/payments',
    consoleLabel: 'Open payments',
  },
  EXPIRY_FOUND_CAPTURE: {
    title: 'Payment Found on an Expired Booking',
    severity: 'critical',
    category: 'Payments',
    action: 'now',
    consolePath: '/admin/payments',
    consoleLabel: 'Open payments',
  },
  LATE_CAPTURE_ATTENTION: {
    title: 'Late Payment Needs Attention',
    severity: 'critical',
    category: 'Payments',
    action: 'now',
    consolePath: '/admin/payments',
    consoleLabel: 'Open payments',
  },
  PAYMENT_RECONCILIATION: {
    title: 'Payment Reconciliation Mismatch',
    severity: 'high',
    category: 'Payments',
    action: 'today',
    consolePath: '/admin/finance-reconciliation',
    consoleLabel: 'Open reconciliation',
  },
  FINANCE_DISCREPANCY_OPENED: {
    title: 'Finance Discrepancy Opened',
    severity: 'high',
    category: 'Payments',
    action: 'today',
    consolePath: '/admin/finance-reconciliation',
    consoleLabel: 'Open reconciliation',
  },
  CONFIRMATION_FAILED_AFTER_PAYMENT: {
    title: 'Paid Booking Not Confirmed',
    severity: 'critical',
    category: 'Payments',
    action: 'now',
    consolePath: '/admin/bookings',
    consoleLabel: 'Open bookings',
  },
  WEBHOOK_DEAD_LETTERED: {
    title: 'Payment Webhook Dead-Lettered',
    severity: 'high',
    category: 'Payments',
    action: 'today',
    consolePath: '/admin/ops',
    consoleLabel: 'Open operations',
  },
  NOTIFICATION_FAILED: {
    title: 'Notification Delivery Failed',
    severity: 'medium',
    category: 'Operations',
    action: 'today',
    consolePath: '/admin/ops',
    consoleLabel: 'Open operations',
  },
  PILOT_AUTO_PAUSED: {
    title: 'Pilot Sales Paused Automatically',
    severity: 'high',
    category: 'Operations',
    action: 'now',
    consolePath: '/admin/events',
    consoleLabel: 'Open events',
  },
  OTP_SMS_BUDGET: {
    title: 'Sign-In SMS Budget Reached',
    severity: 'high',
    category: 'Security',
    action: 'today',
    consolePath: '/admin/ops',
    consoleLabel: 'Open operations',
  },
  AUTH_REFRESH_TOKEN_REUSE: {
    title: 'Possible Stolen Session',
    severity: 'critical',
    category: 'Security',
    action: 'now',
    consolePath: '/admin/audit',
    consoleLabel: 'Open the audit log',
  },
  ADMIN_MFA_LOCKOUT: {
    title: 'Staff Account Locked',
    severity: 'high',
    category: 'Security',
    action: 'now',
    consolePath: '/admin/staff',
    consoleLabel: 'Open staff management',
  },
  ADMIN_ACCESS_CHANGED: {
    // Each builder call names the change (granted, removed, suspended...): see ACCESS_TITLES.
    title: 'Staff Access Changed',
    severity: 'high',
    category: 'Security',
    action: 'if-unexpected',
    consolePath: '/admin/staff',
    consoleLabel: 'Open staff management',
  },
  LOGIN_BACKOFF_BURST: {
    title: 'Password Guessing Detected',
    severity: 'high',
    category: 'Security',
    action: 'today',
    consolePath: '/admin/audit',
    consoleLabel: 'Open the audit log',
  },
  BILLING_PRICE_MISMATCH: {
    title: 'Plan Price Mismatch',
    severity: 'medium',
    category: 'Billing',
    action: 'today',
    consolePath: '/admin/billing',
    consoleLabel: 'Open billing',
  },
  SOLE_OPERATOR_PAYOUT: {
    title: 'Payout Paid by Its Verifier',
    severity: 'medium',
    category: 'Payouts',
    action: 'if-unexpected',
    consolePath: '/admin/payouts',
    consoleLabel: 'Open payouts',
  },
  PAYOUT_ACCOUNT_DISPUTED: {
    title: 'Payout Bank Account Disputed',
    severity: 'critical',
    category: 'Payouts',
    action: 'now',
    consolePath: '/admin/payouts',
    consoleLabel: 'Open payouts',
  },
  EXTERNAL_PAYOUT_RECORDED: {
    title: 'External Payout Recorded',
    severity: 'info',
    category: 'Payouts',
    action: 'if-unexpected',
    consolePath: '/admin/payouts',
    consoleLabel: 'Open payouts',
  },
  BACKUP_UNHEALTHY: {
    title: 'Database Backup Failing',
    severity: 'critical',
    category: 'Operations',
    action: 'now',
    consolePath: '/admin/ops',
    consoleLabel: 'Open operations',
  },
  BACKUP_RECOVERED: {
    title: 'Database Backups Recovered',
    severity: 'info',
    category: 'Operations',
    action: 'none',
    consolePath: '/admin/ops',
    consoleLabel: 'Open operations',
  },
  REDIS_FOREIGN_NAMESPACE: {
    title: 'Redis Holds Another Environment Keys',
    severity: 'high',
    category: 'Operations',
    action: 'today',
    consolePath: '/admin/ops',
    consoleLabel: 'Open operations',
  },
  CANCELLATION_COST_PENDING: {
    title: 'Cancellation Processing Cost Not Settled',
    severity: 'medium',
    category: 'Payouts',
    action: 'today',
    consolePath: '/admin/cancellation-costs',
    consoleLabel: 'Open cancellation costs',
  },
  CANCELLATION_REFUND_STALE: {
    title: 'Cancellation Refunds Not Paid After 48 Hours',
    severity: 'high',
    category: 'Payments',
    action: 'today',
    consolePath: '/admin/refunds',
    consoleLabel: 'Open refunds',
  },
  PLATFORM_PAYOUT_ATTENTION: {
    title: 'ETicketsGo Earnings Payout Needs Attention',
    severity: 'medium',
    category: 'Payments',
    action: 'today',
    consolePath: '/admin/finance-reconciliation',
    consoleLabel: 'Open finance reconciliation',
  },
};

/** The title of a staff-access alert, by the audit action that raised it. */
export const ACCESS_TITLES: Record<string, string> = {
  ADMIN_ROLE_GRANTED: 'Staff Access Granted',
  ADMIN_ROLE_REVOKED: 'Staff Access Removed',
  ADMIN_PERMISSIONS_CHANGED: 'Staff Duties Changed',
  USER_SUSPENDED: 'Staff Account Suspended',
  USER_REINSTATED: 'Staff Account Reinstated',
};

const SEVERITY_WORDS: Record<OpsAlertSeverity, { label: string; tone: EmailTone }> = {
  critical: { label: 'Critical', tone: 'critical' },
  high: { label: 'High', tone: 'caution' },
  medium: { label: 'Medium', tone: 'caution' },
  info: { label: 'Information', tone: 'info' },
};

const ACTION_WORDS: Record<OpsAlertAction, string> = {
  now: 'Action required now.',
  today: 'Action required today.',
  'if-unexpected': 'Action required only if this was not expected.',
  none: 'No action required.',
};

/** APP_ENV as a person says it. An unknown value is shown as it is. */
export function environmentName(appEnv: string): string {
  const names: Record<string, string> = {
    PRODUCTION: 'Production',
    PROD: 'Production',
    UAT: 'UAT',
    QA: 'QA',
    STAGING: 'Staging',
    LOCAL: 'Local',
    DEVELOPMENT: 'Local',
    TEST: 'Test',
  };
  return names[appEnv.trim().toUpperCase()] ?? appEnv;
}

/**
 * One instant, said in every zone the people reading it work in: UTC first (what the logs and
 * the audit use), then India and the US east and west coasts, each with its zone named, so no
 * reader has to work out an offset.
 */
export function alertTimeLine(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const fmt = (timeZone: string, locale: string, withDate: boolean) =>
    new Intl.DateTimeFormat(locale, {
      timeZone,
      ...(withDate ? { day: 'numeric', month: 'short', year: 'numeric' } : {}),
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'short',
    }).format(at);
  const dayIn = (timeZone: string) =>
    new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short' }).format(at);
  const zoned = (timeZone: string, locale: string) => {
    const sameDay = dayIn(timeZone) === dayIn('UTC');
    const time = fmt(timeZone, locale, false);
    // A different calendar day in that zone is said, so "06:05" is never read as the wrong day.
    return sameDay ? time : `${time} (${dayIn(timeZone)})`;
  };
  const utc = fmt('UTC', 'en-GB', true).replace(/,/g, '');
  return [
    utc,
    `${zoned('Asia/Kolkata', 'en-IN')} India`,
    `${zoned('America/New_York', 'en-US')} / ${zoned('America/Los_Angeles', 'en-US')} USA`,
  ].join(' - ');
}

/** A back-office account as the alert may name it. */
export interface StaffPerson {
  name: string;
  email: string;
  superAdmin: boolean;
  /** The back-office role is held now (false once it was removed). */
  staff: boolean;
  suspended: boolean;
  /** Duty codes held now. */
  duties: string[];
}

export interface OpsAlertPeople {
  /** Who made the change, when that account is back-office staff. */
  actor?: StaffPerson | null;
  /** Whom the alert is about, when that account is (or just was) back-office staff. */
  subject?: StaffPerson | null;
}

export interface RenderedOpsAlert {
  subject: string;
  /** The plain-text email body. */
  body: string;
  html: string;
}

export interface OpsAlertRenderInput {
  alert: OpsAlert;
  /** Occurrences since the last alert of this kind and key, this one included. */
  count: number;
  /** ISO instant. */
  at: string;
  appEnv: string;
  /** Resolved from the database by the service, back-office accounts only. Null in the log. */
  people: OpsAlertPeople | null;
  /** A trusted admin console URL (adminConsoleLink), or null when none is configured. */
  consoleUrl: string | null;
  /** Applied to every free-form value before it is shown (redactForOps). */
  redact: (value: string) => string;
  /** The incident reference; computed from the alert when absent. */
  ref?: string;
  /** Set on the email that reaches the flood ceiling (EVERY_OCCURRENCE_CAP). */
  ceilingReached?: boolean;
  /** Set on an email past the ceiling: one that gives power, which is never held back. */
  pastCeiling?: boolean;
  /** Changes held back at the ceiling since the last email of this kind; reported here. */
  heldBack?: number;
}

/** Whether a flood around the ceiling raises this email to critical, act now. */
function escalated(
  input: Pick<OpsAlertRenderInput, 'ceilingReached' | 'pastCeiling' | 'heldBack'>,
) {
  return input.ceilingReached === true || input.pastCeiling === true || (input.heldBack ?? 0) > 0;
}

/** Fact keys that are references, not something a person reads: they go to the technical block. */
const REFERENCE_KEY =
  /(Id|Ids|Ref|Reference|Key)$|^(account|changedBy|action|userId|key|added|removed|amountMinor|currency)$/;

/**
 * An amount in minor units with its currency, as money: "Rs 519.18" in Indian grouping,
 * "$4,500.00" in US grouping. The raw figures stay in the technical reference. Null when either
 * is missing.
 */
export function alertAmount(facts: Record<string, OpsAlertFact>): string | null {
  const minor = facts.amountMinor;
  const currency = typeof facts.currency === 'string' ? facts.currency.toUpperCase() : null;
  if (typeof minor !== 'number' || !Number.isFinite(minor)) return null;
  if (!currency || !/^[A-Z]{3}$/.test(currency)) return null;
  try {
    return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
      style: 'currency',
      currency,
    }).format(minor / 100);
  } catch {
    return null;
  }
}

/** "providerEventId" -> "Provider event id". */
function factLabel(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function presentFacts(facts: Record<string, OpsAlertFact>): [string, string][] {
  return Object.entries(facts)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => [k, String(v)]);
}

function roleLine(p: StaffPerson): string {
  if (!p.staff) return 'None - back-office access removed';
  return p.superAdmin ? 'Super admin (every duty)' : 'Staff';
}

function dutiesLine(p: StaffPerson): string {
  if (p.superAdmin) return 'Every duty (super admin)';
  if (p.duties.length === 0) return p.staff ? 'No duties yet' : 'None';
  return [...p.duties].sort().map(dutyLabel).join(', ');
}

function personLine(p: StaffPerson): string {
  return `${p.name} (${p.email})`;
}

/** The staff-access rows: the whole point of that alert, so they lead the details. */
function accessRows(alert: OpsAlert, people: OpsAlertPeople | null): EmailRow[] {
  const rows: EmailRow[] = [];
  const subject = people?.subject ?? null;
  const actor = people?.actor ?? null;
  const change = alert.access;
  if (subject) {
    rows.push({ label: 'Staff member', value: subject.name });
    rows.push({ label: 'Staff email', value: subject.email });
    rows.push({ label: 'Role now', value: roleLine(subject) });
    rows.push({ label: 'Duties now', value: dutiesLine(subject) });
    if (subject.suspended) rows.push({ label: 'Account status', value: 'Suspended' });
  } else {
    rows.push({ label: 'Staff member', value: 'See the account reference below' });
  }
  if (change?.added?.length)
    rows.push({ label: 'Duties added', value: change.added.map(dutyLabel).join(', ') });
  if (change?.removed?.length)
    rows.push({ label: 'Duties removed', value: change.removed.map(dutyLabel).join(', ') });
  rows.push({
    label: 'Changed by',
    value: actor
      ? personLine(actor)
      : change?.system
        ? 'The platform itself (first administrator setup)'
        : 'See the actor reference below',
  });
  return rows;
}

/** The staff member an alert is about when nothing changed hands (an MFA lockout). */
function staffRows(people: OpsAlertPeople | null): EmailRow[] {
  const p = people?.subject;
  if (!p) return [];
  return [
    { label: 'Staff member', value: p.name },
    { label: 'Staff email', value: p.email },
    { label: 'Role', value: roleLine(p) },
  ];
}

/** What the reader does, by kind. Staff access gets the expected / not expected split. */
function guidance(alert: OpsAlert, copy: OpsAlertCopy, flood = false): string[] {
  if (alert.kind === 'ADMIN_ACCESS_CHANGED' && flood) {
    return [
      `More than ${EVERY_OCCURRENCE_CAP} staff access changes in ${
        EVERY_OCCURRENCE_WINDOW_MS / 60_000
      } minutes is not normal. Open the audit log now and find who made them.`,
      'If nobody planned them: suspend the account that made them in Admin console > Staff, ' +
        'undo what it changed (any access it granted first), and have its password and second ' +
        'factor reset.',
    ];
  }
  if (alert.kind === 'ADMIN_ACCESS_CHANGED') {
    return [
      'If you or a colleague made this change on purpose, no action is needed. This email is ' +
        'the record that the operations inbox saw it.',
      'If nobody expected it: undo it in Admin console > Staff, ask the person who made it, and ' +
        'read the audit log entry. If that person did not make it, their account may be in ' +
        "somebody else's hands: suspend it and have its password and second factor reset.",
    ];
  }
  const lines = [redactProse(alert.where)];
  if (copy.action === 'if-unexpected')
    lines.unshift('If this was planned, no action is needed. If it was not, act on it today.');
  return lines;
}

/**
 * Kinds mailed on every occurrence, never grouped. A change to who holds back-office power is
 * each its own event: grouping two grants to one account inside a window would hide the
 * second from the inbox, which is exactly the change an intruder would make next.
 */
export const EVERY_OCCURRENCE_KINDS: ReadonlySet<OpsAlertKind> = new Set<OpsAlertKind>([
  'ADMIN_ACCESS_CHANGED',
]);

/**
 * The flood ceiling for those kinds: up to this many emails per window, each its own. A
 * scripted or compromised admin could otherwise bury the inbox and spend the email quota the
 * payment alerts need. The email that reaches the ceiling says so and is raised to critical.
 * Past it, only changes that take power away (a removal, a suspension, duties only removed) are
 * held back: each still writes its own log line, the audit log records every one, and the next
 * email (or a summary at the end of the window) says how many were held. A change that gives
 * power is never held back (grantsPower), so a flood of removals cannot hide the grant after it.
 */
export const EVERY_OCCURRENCE_CAP = 20;
export const EVERY_OCCURRENCE_WINDOW_MS = 10 * 60_000;

/** Audit actions that only take power away. Anything else, unknown actions included, gives it. */
const POWER_REMOVING_ACTIONS: ReadonlySet<string> = new Set([
  'ADMIN_ROLE_REVOKED',
  'USER_SUSPENDED',
]);

/**
 * Whether an alert is about giving back-office power: a grant, a reinstatement, an added duty.
 * Fails safe: an access alert whose action is not known to only remove power counts as giving it.
 */
export function grantsPower(alert: OpsAlert): boolean {
  const access = alert.access;
  if (!access) return false;
  if (access.added?.length) return true;
  if (access.action === 'ADMIN_PERMISSIONS_CHANGED') return !access.removed?.length;
  return !POWER_REMOVING_ACTIONS.has(access.action);
}

/**
 * The end-of-window summary of staff access changes held back at the ceiling. Constant text and a
 * count: the changes themselves are in the audit log and in one log line each.
 */
export function heldBackSummaryAlert(kind: OpsAlertKind, heldBack: number): OpsAlert {
  return {
    kind,
    key: 'held-back',
    title: 'Staff Access Changes Not Emailed',
    summary: `${heldBack} staff access ${heldBack === 1 ? 'change was' : 'changes were'} not emailed after the email limit was reached`,
    facts: {},
    where:
      'Audit log actions ADMIN_ROLE_REVOKED, USER_SUSPENDED and ADMIN_PERMISSIONS_CHANGED ' +
      'from the last few minutes. A flood of access changes is not ' +
      'normal: if nobody planned it, find who made them and revoke that account in Admin ' +
      'console > Staff.',
  };
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * A short reference for one incident, "OPS-7K3Q2M", for the subject, the body and the log.
 *
 * One-way: a hash of the environment, the kind and the grouping key, so it names no booking,
 * payment or account, and cannot be turned back into one. The same incident repeating keeps
 * its reference (the mail client threads the repeats together); a different incident gets
 * another. A kind mailed on every occurrence adds a random part, so each change is its own
 * thread, even two identical changes in the same millisecond. The log line carries the reference beside the ids, which is how to look one up.
 */
export function incidentReference(appEnv: string, alert: OpsAlert): string {
  const parts = [appEnv, alert.kind, alert.key];
  if (EVERY_OCCURRENCE_KINDS.has(alert.kind)) parts.push(randomUUID());
  const digest = createHash('sha256').update(parts.join('\u0000')).digest();
  let out = '';
  for (let i = 0; i < 6; i++) out += CROCKFORD[digest[i] % 32];
  return `OPS-${out}`;
}

/** Facts the log line may carry: ids, codes, counts, amounts, times. Anything else is left out. */
const LOG_FACT_KEYS: ReadonlySet<string> = new Set([
  'account',
  'accountId',
  'accountVersion',
  'accounts',
  'added',
  'amountMinor',
  'attempts',
  'bookingId',
  'bookingStatus',
  'budget',
  'changedBy',
  'channel',
  'checkedAt',
  'currency',
  'dailyLimit',
  'dayUtc',
  'discrepancyId',
  'entityRef',
  'environment',
  'errorCode',
  'eventType',
  'failureClass',
  'firstAlertedAt',
  'foreignNamespaces',
  'fundingSource',
  'lateCaptureId',
  'lockedMinutes',
  'method',
  'mode',
  'netMinor',
  'newestLocalBackup',
  'newestOffsiteBackup',
  'notificationId',
  'notificationType',
  'organizationId',
  'ownNamespace',
  'ownerConfirmedAt',
  'pausedEventIds',
  'paymentEnv',
  'paymentId',
  'payoutId',
  'permanent',
  'phase',
  'provider',
  'providerEventId',
  'providerOrderId',
  'providerPaymentId',
  'providerPendingMinor',
  'providerRef',
  'removed',
  'resolvedProblems',
  'scanComplete',
  'scannedKeys',
  'sentToday',
  'sourceAlert',
  'state',
  'threshold',
  'trigger',
  'type',
  'userId',
  'verificationMethod',
  'verifiedAt',
  'version',
  'wasVerified',
  'webhookEventId',
  'windowMinutes',
  'windowStartUtc',
]);
/** Numbered lines built from codes and ids: payment1..payment10 of the daily reconciliation. */
const LOG_FACT_PATTERN = /^payment\d{1,2}$/;
/** A count under a finding code (CAPTURED_NOT_RECORDED: 2), or how many were examined. */
const LOG_COUNT_KEY = /^(?:[A-Z][A-Z0-9_]{2,40}|examined)$/;
/** A value shaped like an id, code, number or time. Prose, addresses and long text are not. */
const LOG_SAFE_VALUE = /^[A-Za-z0-9_.:+\-/, ]{1,160}$/;

/**
 * The line written to the log for an alert: structured, and allowlisted rather than redacted.
 * The log ships to a log service, so it carries no names, no addresses, no free text and no
 * prose fact (a discrepancy's detail, an exception message): only the facts in LOG_FACT_KEYS
 * whose values look like ids or codes. The email to the operations inbox is where the rest is.
 */
export function renderOpsAlertLog(input: {
  alert: OpsAlert;
  count: number;
  at: string;
  appEnv: string;
  ref: string;
  ceilingReached?: boolean;
  pastCeiling?: boolean;
  heldBack?: number;
  /** True on the log line of a change held back at the ceiling: not emailed. */
  notEmailed?: boolean;
}): string {
  const { alert } = input;
  const base = opsAlertRecord(alert);
  const record = {
    event: 'ops_alert',
    kind: base.kind,
    ref: input.ref,
    severity: escalated(input) ? 'critical' : base.severity,
    env: input.appEnv,
    at: input.at,
    count: input.count,
    ...(input.ceilingReached ? { ceilingReached: true } : {}),
    ...(input.pastCeiling ? { pastCeiling: true } : {}),
    ...(input.heldBack ? { heldBack: input.heldBack } : {}),
    ...(input.notEmailed ? { emailed: false } : {}),
    ...base.detail,
  };
  const title = alert.title ?? OPS_ALERT_COPY[alert.kind].title;
  return `[ETicketsGo ${input.appEnv}] ${title} - ${input.ref} | ${JSON.stringify(record)}`;
}

/**
 * The allowlisted record of an alert, for anything that leaves the platform but the email: the
 * log line above and the Sentry event (ops-alert-sentry.bridge.ts). Kind, severity, the access
 * change's ids and codes, and the facts that pass LOG_FACT_KEYS with id-shaped values. Never the
 * summary, the title an emitter wrote, the "where" prose, a name or an address.
 */
export function opsAlertRecord(alert: OpsAlert): {
  kind: OpsAlertKind;
  severity: OpsAlertSeverity;
  detail: Record<string, unknown>;
} {
  const facts: Record<string, string | number | boolean> = {};
  let omitted = 0;
  for (const [k, v] of Object.entries(alert.facts)) {
    if (v === null || v === undefined || v === '') continue;
    const listed =
      LOG_FACT_KEYS.has(k) ||
      LOG_FACT_PATTERN.test(k) ||
      (typeof v === 'number' && LOG_COUNT_KEY.test(k));
    const ok = listed && (typeof v !== 'string' || (LOG_SAFE_VALUE.test(v) && !v.includes('@')));
    if (ok) facts[k] = v;
    else omitted++;
  }
  return {
    kind: alert.kind,
    severity: OPS_ALERT_COPY[alert.kind].severity,
    detail: {
      ...(alert.access
        ? {
            action: alert.access.action,
            actorUserId: alert.access.actorUserId,
            subjectUserId: alert.access.subjectUserId,
            ...(alert.access.added?.length ? { added: alert.access.added } : {}),
            ...(alert.access.removed?.length ? { removed: alert.access.removed } : {}),
            reasonRecorded: alert.access.reasonRecorded ?? false,
          }
        : {}),
      ...(alert.staffUserId ? { staffUserId: alert.staffUserId } : {}),
      facts,
      ...(omitted ? { factsOmitted: omitted } : {}),
    },
  };
}

export function renderOpsAlert(input: OpsAlertRenderInput): RenderedOpsAlert {
  const { alert, count, at, people, redact } = input;
  const copy = escalated(input)
    ? { ...OPS_ALERT_COPY[alert.kind], severity: 'critical' as const, action: 'now' as const }
    : OPS_ALERT_COPY[alert.kind];
  const title = redact(alert.title ?? copy.title);
  const env = environmentName(redact(input.appEnv));
  const severity = SEVERITY_WORDS[copy.severity];
  // The subject keeps APP_ENV exactly as configured ("[ETicketsGo PRODUCTION]"), as it always
  // has: inbox filters match on it. The incident reference after the title keeps two
  // incidents of one kind in two threads, without an id in the subject.
  const ref = input.ref ?? incidentReference(input.appEnv, alert);
  const subject = `[ETicketsGo ${redact(input.appEnv)}] ${title} - ${ref}`;
  const summary = redact(alert.summary);
  const when = alertTimeLine(at);

  const facts = presentFacts(alert.facts);
  const readable = facts.filter(([k]) => !REFERENCE_KEY.test(k));
  const references = facts.filter(([k]) => REFERENCE_KEY.test(k));
  const amount = alertAmount(alert.facts);

  const details: EmailRow[] = [
    ...(alert.access ? accessRows(alert, people) : staffRows(people)),
    ...(alert.access?.reasonRecorded
      ? [{ label: 'Reason given', value: 'Yes. Read it in the audit log (sign-in required).' }]
      : []),
    ...(amount ? [{ label: 'Amount', value: amount }] : []),
    ...readable.map(([k, v]) => ({ label: factLabel(k), value: redact(v) })),
    { label: 'Date and time', value: when },
    { label: 'Environment', value: env },
    { label: 'Incident reference', value: ref },
    {
      label: 'Occurrences',
      value:
        count > 1
          ? `${count} of this same incident since its last email (repeats of ${ref} are grouped)`
          : '1',
    },
    ...(input.ceilingReached
      ? [
          {
            label: 'Email limit reached',
            value: `This is email ${EVERY_OCCURRENCE_CAP + 1} of this kind in ${
              EVERY_OCCURRENCE_WINDOW_MS / 60_000
            } minutes. Until that time is up, changes that remove or suspend access are not emailed: each one is in the audit log (sign-in required) and the server log, and the next email says how many. A change that gives access or duties is always emailed. Check the audit log now.`,
          },
        ]
      : []),
    ...(input.pastCeiling
      ? [
          {
            label: 'Email limit reached',
            value: `More than ${EVERY_OCCURRENCE_CAP} staff access changes in ${
              EVERY_OCCURRENCE_WINDOW_MS / 60_000
            } minutes. This one gives access or duties, so it is emailed anyway. Check the audit log now.`,
          },
        ]
      : []),
    ...(input.heldBack
      ? [
          {
            label: 'Changes not emailed',
            value: `${input.heldBack} staff access ${
              input.heldBack === 1 ? 'change that removed' : 'changes that removed'
            } or suspended access ${
              input.heldBack === 1 ? 'was' : 'were'
            } not emailed after the email limit was reached. Each one is in the audit log (sign-in required) and the server log.`,
          },
        ]
      : []),
  ];
  const technical: EmailRow[] = [
    { label: 'Alert type', value: alert.kind },
    ...(alert.access ? [{ label: 'Audit action', value: redact(alert.access.action) }] : []),
    { label: 'Environment code', value: redact(input.appEnv) },
    { label: 'Time (UTC, ISO 8601)', value: at },
    ...references.map(([k, v]) => ({ label: factLabel(k), value: redact(v) })),
  ];
  const todo = guidance(alert, copy, escalated(input));
  const noticeTitle = `${severity.label} severity. ${ACTION_WORDS[copy.action]}`;
  const consoleUrl = input.consoleUrl;

  const text = [
    title,
    noticeTitle,
    '',
    `What happened: ${summary}`,
    '',
    'Details:',
    ...details.map((r) => `- ${r.label}: ${r.value}`),
    '',
    'What to do:',
    ...todo,
    ...(consoleUrl ? ['', `${copy.consoleLabel}: ${consoleUrl}`] : []),
    '',
    'Technical reference (for whoever investigates):',
    ...technical.map((r) => `- ${r.label}: ${r.value}`),
    '',
    'This alert goes only to the ETicketsGo operations inbox. It names back-office staff, never ' +
      'a customer: customer details are in the admin console.',
  ].join('\n');

  const view: EmailView = {
    locale: 'en',
    subject,
    preheader: `${severity.label} - ${summary}`,
    eyebrow: `${copy.category} alert - ${env}`,
    heading: title,
    notice: { tone: severity.tone, title: noticeTitle, text: summary },
    paragraphs: [],
    rows: details,
    sections: [{ title: 'What to do', paragraphs: todo }],
    cta: consoleUrl ? { label: copy.consoleLabel, url: consoleUrl } : null,
    technical: { title: 'Technical reference', rows: technical },
    footerNote:
      `You get this because your address is on the ETicketsGo operations alert list for ${env}. ` +
      'It names back-office staff, never a customer. Do not forward it outside the operations team.',
    help: null,
    legal: 'ETicketsGo operations alert. Internal.',
  };
  return { subject, body: text, html: renderEmailHtml(view) };
}
