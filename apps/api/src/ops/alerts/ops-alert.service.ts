import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NotificationType } from '@eticketsgo/shared-types';
import { RedisService } from '../../redis/redis.service';
import {
  EMAIL_TRANSPORT,
  type EmailTransport,
} from '../../notifications/channels/transports/email.transport';
import { PrismaService } from '../../prisma/prisma.service';
import { adminConsoleLink } from '../../common/console-urls';
import {
  EVERY_OCCURRENCE_CAP,
  EVERY_OCCURRENCE_KINDS,
  EVERY_OCCURRENCE_WINDOW_MS,
  grantsPower,
  heldBackSummaryAlert,
  incidentReference,
  OPS_ALERT_COPY,
  renderOpsAlert,
  renderOpsAlertLog,
  type OpsAlertPeople,
  type StaffPerson,
} from './ops-alert-render';

import type { OpsAlert, OpsAlertKind } from './ops-alert-types';
import { redactForOps } from './ops-redact';

export type { OpsAlert, OpsAlertFact, OpsAlertKind } from './ops-alert-types';
export { redactForOps } from './ops-redact';

export interface OpsAlertResult {
  /** True when this occurrence produced an alert (logged, and emailed if configured). */
  raised: boolean;
  /** Occurrences since the previous alert for the same kind and key, this one included. */
  count: number;
  /** How many recipients the email reached. 0 when not configured or every send failed. */
  delivered: number;
  /**
   * The provider's message id for each accepted send (SES `MessageId`), in recipient order;
   * null where the transport gave none. Absent when nothing was accepted.
   */
  messageIds?: (string | null)[];
}

export interface OpsAlertStatus {
  /** True only when there is at least one recipient AND a real email provider. */
  configured: boolean;
  status: 'configured' | 'not_configured';
  /** Why it is not configured, in plain words. Null when configured. */
  reason: string | null;
  recipients: number;
  emailProvider: string;
  lastAlertAt: string | null;
  lastAlertKind: OpsAlertKind | null;
}

/** Fifteen minutes, per the owner's brief: the first one, then at most one per window. */
export const DEFAULT_THROTTLE_MS = 15 * 60 * 1000;

/**
 * Kinds whose key is ONE entity (a booking, a capture). A retry loop on the same booking would
 * otherwise mail every fifteen minutes for as long as it retries; one alert per entity per six
 * hours is enough to start a person on it.
 */
const PER_ENTITY_THROTTLE_MS = 6 * 60 * 60 * 1000;
/**
 * The SMS budget alert is keyed by phase, budget and UTC day, so each distinct event already
 * has its own key. A day-long window means an attack that keeps hitting a spent budget (or a
 * Postgres fallback that cannot share the "already alerted" flag) is still ONE email that day.
 */
const PER_DAY_THROTTLE_MS = 24 * 60 * 60 * 1000;
const THROTTLE_MS: Record<OpsAlertKind, number> = {
  WEBHOOK_SIGNATURE_REJECTED: DEFAULT_THROTTLE_MS,
  CAPTURE_NOT_APPLIED: PER_ENTITY_THROTTLE_MS,
  EXPIRY_FOUND_CAPTURE: PER_ENTITY_THROTTLE_MS,
  LATE_CAPTURE_ATTENTION: PER_ENTITY_THROTTLE_MS,
  // Keyed by UTC day: the check runs daily and sends one summary of everything it found.
  PAYMENT_RECONCILIATION: PER_DAY_THROTTLE_MS,
  FINANCE_DISCREPANCY_OPENED: DEFAULT_THROTTLE_MS,
  CONFIRMATION_FAILED_AFTER_PAYMENT: PER_ENTITY_THROTTLE_MS,
  WEBHOOK_DEAD_LETTERED: DEFAULT_THROTTLE_MS,
  NOTIFICATION_FAILED: DEFAULT_THROTTLE_MS,
  // Grouped by trigger. Each pause is written to the audit log; the email is the nudge.
  PILOT_AUTO_PAUSED: DEFAULT_THROTTLE_MS,
  OTP_SMS_BUDGET: PER_DAY_THROTTLE_MS,
  // Grouped as one kind: a replay storm is one email with a count, not one per account.
  AUTH_REFRESH_TOKEN_REUSE: DEFAULT_THROTTLE_MS,
  // Keyed by account: each locked account is named at once, then counted.
  ADMIN_MFA_LOCKOUT: DEFAULT_THROTTLE_MS,
  // Not used: every staff access change is mailed on its own (EVERY_OCCURRENCE_KINDS).
  ADMIN_ACCESS_CHANGED: DEFAULT_THROTTLE_MS,
  // Keyed by window, and raised once per window by the counter itself (login-backoff.ts).
  LOGIN_BACKOFF_BURST: DEFAULT_THROTTLE_MS,
  // Keyed by key mode; the check runs daily, so one email a day while the drift lasts.
  BILLING_PRICE_MISMATCH: PER_DAY_THROTTLE_MS,
  // Keyed by payout: one email per use, and a payout can be paid only once.
  SOLE_OPERATOR_PAYOUT: PER_ENTITY_THROTTLE_MS,
  // Keyed by account version: one email per dispute.
  PAYOUT_ACCOUNT_DISPUTED: PER_ENTITY_THROTTLE_MS,
  // Keyed by payout: one email per recorded external payment.
  EXTERNAL_PAYOUT_RECORDED: PER_ENTITY_THROTTLE_MS,
  // Keyed by the set of problems. Fifteen minutes so an undelivered email is retried at the
  // monitor's next check; duplicates are prevented by the monitor's recorded state, not this.
  BACKUP_UNHEALTHY: DEFAULT_THROTTLE_MS,
  BACKUP_RECOVERED: DEFAULT_THROTTLE_MS,
  // Keyed by the set of foreign roots; checked daily, so one email a day while it persists.
  REDIS_FOREIGN_NAMESPACE: PER_DAY_THROTTLE_MS,
  // Keyed by cost row, and raised once per row by the sweep itself (`pendingAlertedAt`).
  CANCELLATION_COST_PENDING: PER_ENTITY_THROTTLE_MS,
  // One fixed key, checked every sweep: one email a day while any cancellation refund waits.
  CANCELLATION_REFUND_STALE: PER_DAY_THROTTLE_MS,
  // Keyed by payout (one email per failed payout) or by day for a wrong schedule.
  PLATFORM_PAYOUT_ATTENTION: PER_ENTITY_THROTTLE_MS,
};

/**
 * Something that wants to act on every occurrence, not only on the throttled email: the pilot's
 * automatic pause (apps/api/src/pilot). Called before the throttle, never awaited by `notify`.
 */
export type OpsAlertListener = (alert: OpsAlert) => unknown;

const REDIS_PREFIX = 'ops-alert';
/** Held-back counts live a day at most: long enough for the summary, never forever. */
const HELD_TTL_MS = 24 * 60 * 60_000;

/** Where a staff-access flood stands for one email (ops-alert-render.ts). */
type FloodState = { ceilingReached?: boolean; pastCeiling?: boolean; heldBack?: number };
const LAST_KEY = `${REDIS_PREFIX}:last`;
/** How long an alert may wait for the staff names before it goes with ids only. */
const PEOPLE_LOOKUP_MS = 4000;
/** How long a "Staff Access Granted" alert waits for the duties granted in the same step. */
const GRANT_SETTLE_MS = 1500;

/** The SES message tag that marks an ops alert, and the one that names its kind. */
export const OPS_ALERT_TAG = 'etg-message';
export const OPS_ALERT_TAG_VALUE = 'ops-alert';
export const OPS_ALERT_KIND_TAG = 'etg-ops-alert-kind';

/**
 * An ops recipient as it may appear in a log: the first two characters of the mailbox, then
 * `***@` and the domain (`op***@example.com`). Never the full address.
 */
export function maskOpsRecipient(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email.slice(0, Math.min(2, at))}***@${email.slice(at + 1)}`;
}

/** Comma-separated list, trimmed, anything that is not shaped like an address dropped. */
export function parseOpsAlertEmails(raw: string | undefined | null): string[] {
  return readOpsAlertEmails(raw).recipients;
}

/**
 * The recipient list, plus how many entries were left out, so a typo in the variable shows.
 *
 * More recipients are added by editing OPS_ALERT_EMAILS (comma or semicolon separated); no code
 * change. Addresses compare without case, so one inbox listed twice is mailed once.
 */
export function readOpsAlertEmails(raw: string | undefined | null): {
  recipients: string[];
  invalid: number;
  duplicates: number;
} {
  const recipients: string[] = [];
  const seen = new Set<string>();
  let invalid = 0;
  let duplicates = 0;
  for (const part of (raw ?? '').split(/[,;]/)) {
    const s = part.trim();
    if (!s) continue;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) {
      invalid += 1;
      continue;
    }
    const key = s.toLowerCase();
    if (seen.has(key)) {
      duplicates += 1;
      continue;
    }
    seen.add(key);
    recipients.push(s);
  }
  return { recipients, invalid, duplicates };
}

/**
 * Tells a person, by email, that a money-critical path has met something it could not handle.
 *
 * ── WHY IT EXISTS ─────────────────────────────────────────────────────────────────
 * On 2026-10-06 a real UPI payment was captured on production while every Razorpay webhook was
 * refused for a bad secret. The code logged an ERROR thirteen times and nobody read it for
 * days. This is the smallest thing that would have made a phone buzz: a short plain-text email
 * through the email transport the platform already runs (SES), to `OPS_ALERT_EMAILS`.
 *
 * ── THE RULES IT KEEPS ────────────────────────────────────────────────────────────
 * - It never throws and never makes a caller wait. `notify` swallows every failure, and the
 *   hooks call it without awaiting, so a broken SES or Redis cannot slow or fail a webhook, a
 *   confirmation or a sweep. What those paths decide and write is exactly what it was.
 * - Throttled per kind and key, shared across replicas through Redis (memory if Redis is
 *   down): the first occurrence alerts at once, then at most one per window, carrying how many
 *   happened since the last alert. A webhook storm is one email every fifteen minutes.
 * - Ids, amounts, statuses and codes only. Never a secret, a signature, card or UPI data, a
 *   customer's email or phone, or a payload. Every fact is redacted again on the way out.
 * - Unset recipients is not an error: the alert is logged at ERROR, and the admin ops health
 *   says "ops alerts: not configured".
 *
 * It goes straight to the transport rather than through NotificationService on purpose: an
 * alert about notifications failing must not be queued behind the notifications that are
 * failing, and an ops address is not a customer with preferences, consent or a locale.
 */
@Injectable()
export class OpsAlertService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('OpsAlert');
  private readonly recipients: string[];
  private readonly ignoredRecipients: { invalid: number; duplicates: number };
  private readonly appEnv: string;
  /** Used when Redis is absent or refusing: per-process, so a restart forgets. */
  private readonly memory = new Map<string, { gateUntil: number; count: number }>();
  private memoryLast: { at: string; kind: OpsAlertKind } | null = null;
  private readonly listeners: OpsAlertListener[] = [];
  /** The pending end-of-window summary of held-back staff access changes, if any. */
  private heldTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    @Optional() private readonly config?: ConfigService,
    @Optional() @Inject(EMAIL_TRANSPORT) private readonly transport?: EmailTransport,
    @Optional() private readonly redis?: RedisService,
    /** For tests: a fixed clock. */
    @Optional() @Inject('OPS_ALERT_CLOCK') private readonly now: () => number = Date.now,
    /** Names the back-office staff in a staff-access or lockout alert. Absent: ids only. */
    @Optional() private readonly prisma?: PrismaService,
  ) {
    const parsed = readOpsAlertEmails(this.config?.get<string>('OPS_ALERT_EMAILS'));
    this.recipients = parsed.recipients;
    this.ignoredRecipients = { invalid: parsed.invalid, duplicates: parsed.duplicates };
    this.appEnv = this.config?.get<string>('APP_ENV') ?? 'LOCAL';
  }

  onModuleInit(): void {
    const s = this.describe();
    const { invalid, duplicates } = this.ignoredRecipients;
    // Counts only, never an address: this line ships to a log service.
    const ignored = [
      invalid ? `${invalid} not an email address` : '',
      duplicates ? `${duplicates} duplicate` : '',
    ].filter(Boolean);
    this.logger.log(
      `Ops alerts: ${this.recipients.length} recipient(s)` +
        (ignored.length ? `; ignored ${ignored.join(', ')}` : '') +
        '.',
    );
    if (invalid) {
      this.logger.warn(
        `OPS_ALERT_EMAILS has ${invalid} entry(ies) that are not email addresses; they get no alerts.`,
      );
    }
    if (!s.configured) {
      // Once at boot, so a deployment without alerting says so where it starts.
      this.logger.warn(`Ops alerts are not configured: ${s.reason}`);
    }
  }

  /**
   * Record one occurrence and alert if the throttle allows. Never rejects.
   *
   * Callers use `void alerts.notify(...)`: the returned promise is for tests and for the rare
   * caller that has already finished its own work.
   */
  async notify(alert: OpsAlert): Promise<OpsAlertResult> {
    this.fanOut(alert);
    try {
      const gate = await this.claim(alert);
      if (!gate.won) {
        // A staff access change held back at the flood ceiling is not emailed, but it still gets
        // its own log line (every change stays individually on record outside the database too)
        // and is counted, so the next email or the end-of-window summary says how many.
        if (EVERY_OCCURRENCE_KINDS.has(alert.kind)) {
          const at = new Date(this.now()).toISOString();
          const ref = incidentReference(this.appEnv, alert);
          this.logger.error(
            renderOpsAlertLog({
              alert,
              count: gate.count,
              at,
              appEnv: this.appEnv,
              ref,
              notEmailed: true,
            }),
          );
          if ((await this.holdBack(alert.kind)) === 1) this.scheduleHeldSummary(alert.kind);
        }
        return { raised: false, count: gate.count, delivered: 0 };
      }
      const heldBack = EVERY_OCCURRENCE_KINDS.has(alert.kind) ? await this.takeHeld(alert.kind) : 0;
      return await this.deliver(alert, gate.count, {
        ceilingReached: gate.ceilingReached === true,
        pastCeiling: gate.pastCeiling === true,
        heldBack,
      });
    } catch (err) {
      // An alert that cannot be raised must never become the caller's failure.
      this.logger.error(
        `Ops alert ${alert.kind} could not be raised: ${err instanceof Error ? err.message : err}`,
      );
      return { raised: false, count: 0, delivered: 0 };
    }
  }

  /** Log, then email: the one path every raised alert takes. */
  private async deliver(
    alert: OpsAlert,
    count: number,
    flood: FloodState,
  ): Promise<OpsAlertResult> {
    const at = new Date(this.now()).toISOString();
    const people = await this.lookupPeople(alert);
    const ref = incidentReference(this.appEnv, alert);
    const { subject, body, html } = this.render(alert, count, at, people, ref, flood);
    // Always logged at ERROR, configured or not: the log is the one place it cannot be lost.
    // The log ships to a log service, so it gets a structured, allowlisted record (ids,
    // codes, counts), never the email body: no names, no addresses, no free text.
    this.logger.error(renderOpsAlertLog({ alert, count, at, appEnv: this.appEnv, ref, ...flood }));
    const { delivered, messageIds } = await this.send(alert.kind, subject, body, html);
    await this.markLast(at, alert.kind);
    return {
      raised: true,
      count,
      delivered,
      ...(messageIds.length ? { messageIds } : {}),
    };
  }

  /**
   * Email how many staff access changes were held back at the ceiling, if any are still unreported.
   * Runs on a timer just after the window in which the first one was held, so a flood that stops
   * at the ceiling is still summed up; the next change's email reports them otherwise. Taking the
   * count is atomic, so of several replicas or a timer and an email, exactly one reports it.
   */
  async flushHeldBack(kind: OpsAlertKind = 'ADMIN_ACCESS_CHANGED'): Promise<OpsAlertResult | null> {
    try {
      const heldBack = await this.takeHeld(kind);
      if (heldBack < 1) return null;
      const summary = heldBackSummaryAlert(kind, heldBack);
      this.fanOut(summary);
      return await this.deliver(summary, 1, { heldBack });
    } catch (err) {
      this.logger.error(
        `Ops alert held-back summary could not be raised: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  onModuleDestroy(): void {
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
  }

  private scheduleHeldSummary(kind: OpsAlertKind): void {
    if (this.heldTimer) return;
    const now = this.now();
    const windowEnd =
      (Math.floor(now / EVERY_OCCURRENCE_WINDOW_MS) + 1) * EVERY_OCCURRENCE_WINDOW_MS;
    const delay = Math.min(Math.max(windowEnd - now, 0), EVERY_OCCURRENCE_WINDOW_MS) + 1_000;
    const timer = setTimeout(() => {
      this.heldTimer = null;
      void this.flushHeldBack(kind);
    }, delay);
    timer.unref?.();
    this.heldTimer = timer;
  }

  /** Count one change held back at the ceiling; returns the unreported total. */
  private async holdBack(kind: OpsAlertKind): Promise<number> {
    const id = `held:${kind}`;
    if (this.redis) {
      try {
        const c = this.redis.client;
        const n = await c.incr(`${REDIS_PREFIX}:${id}`);
        await c.pexpire(`${REDIS_PREFIX}:${id}`, HELD_TTL_MS);
        return n;
      } catch {
        // Fall through to the in-process count.
      }
    }
    const entry = this.memory.get(id) ?? { gateUntil: Number.MAX_SAFE_INTEGER, count: 0 };
    entry.count += 1;
    this.memory.set(id, entry);
    return entry.count;
  }

  /** Read and reset the unreported held-back count, atomically. */
  private async takeHeld(kind: OpsAlertKind): Promise<number> {
    const id = `held:${kind}`;
    if (this.redis) {
      try {
        const c = this.redis.client;
        const n = await c.getset(`${REDIS_PREFIX}:${id}`, '0');
        await c.pexpire(`${REDIS_PREFIX}:${id}`, HELD_TTL_MS);
        return Number(n ?? 0) || 0;
      } catch {
        // Fall through to the in-process count.
      }
    }
    const entry = this.memory.get(id);
    if (!entry) return 0;
    this.memory.delete(id);
    return entry.count;
  }

  /**
   * Hear about every occurrence. The listener runs on its own promise: a slow or failing
   * listener cannot delay or fail `notify`, and so cannot reach the money path that called it.
   */
  subscribe(listener: OpsAlertListener): void {
    this.listeners.push(listener);
  }

  private fanOut(alert: OpsAlert): void {
    for (const listener of this.listeners) {
      void Promise.resolve()
        .then(() => listener(alert))
        .catch((err: unknown) =>
          this.logger.error(
            `Ops alert listener failed on ${alert.kind}: ${
              err instanceof Error ? redactForOps(err.message) : 'unknown error'
            }`,
          ),
        );
    }
  }

  /** Read-only status for the admin ops health. Never throws. */
  async status(): Promise<OpsAlertStatus> {
    const base = this.describe();
    let last = this.memoryLast;
    try {
      const raw = this.redis ? await this.redis.client.get(LAST_KEY) : null;
      if (raw) last = JSON.parse(raw) as { at: string; kind: OpsAlertKind };
    } catch {
      // Redis down: the in-process value is the best we have.
    }
    return { ...base, lastAlertAt: last?.at ?? null, lastAlertKind: last?.kind ?? null };
  }

  private describe(): Omit<OpsAlertStatus, 'lastAlertAt' | 'lastAlertKind'> {
    const emailProvider = this.transport?.name ?? 'none';
    const reason =
      this.recipients.length === 0
        ? 'OPS_ALERT_EMAILS is not set, so alerts are written to the log only.'
        : emailProvider === 'log' || emailProvider === 'none'
          ? `EMAIL_PROVIDER is ${emailProvider}, so alert emails are written to the log only.`
          : null;
    return {
      configured: reason === null,
      status: reason === null ? 'configured' : 'not_configured',
      reason,
      recipients: this.recipients.length,
      emailProvider,
    };
  }

  /**
   * Count this occurrence and decide whether it opens a new window.
   *
   * Redis first, because the API and the worker are separate processes and a webhook storm
   * hits every API replica: only a shared gate keeps it to one email. SET NX PX is the gate;
   * the counter is read and reset by whoever wins it, so the email says how many happened.
   */
  private async claim(
    alert: OpsAlert,
  ): Promise<{ won: boolean; count: number; ceilingReached?: boolean; pastCeiling?: boolean }> {
    const { kind, key } = alert;
    // Never grouped: every change to back-office power is mailed on its own, up to a ceiling.
    // Past it only changes that take power away are held back; one that gives power never is.
    if (EVERY_OCCURRENCE_KINDS.has(kind)) {
      const n = await this.countInWindow(kind);
      if (n <= EVERY_OCCURRENCE_CAP) return { won: true, count: 1 };
      if (n === EVERY_OCCURRENCE_CAP + 1) return { won: true, count: 1, ceilingReached: true };
      if (grantsPower(alert)) return { won: true, count: 1, pastCeiling: true };
      return { won: false, count: n };
    }
    const windowMs = THROTTLE_MS[kind] ?? DEFAULT_THROTTLE_MS;
    const id = `${kind}:${redactForOps(key).slice(0, 120)}`;
    if (this.redis) {
      try {
        const c = this.redis.client;
        const counterKey = `${REDIS_PREFIX}:count:${id}`;
        const seen = await c.incr(counterKey);
        // The counter outlives a few windows so a slow trickle is still counted, then goes.
        await c.pexpire(counterKey, windowMs * 4);
        const won = await c.set(`${REDIS_PREFIX}:gate:${id}`, '1', 'PX', windowMs, 'NX');
        if (won !== 'OK') return { won: false, count: seen };
        const total = await c.getset(counterKey, '0');
        return { won: true, count: Math.max(1, Number(total ?? seen) || seen) };
      } catch {
        // Fall through to the in-process gate.
      }
    }
    const now = this.now();
    if (this.memory.size > 1000) {
      // Bounded: keys include booking ids, and a long Redis outage must not grow this forever.
      for (const [k, v] of this.memory) if (v.gateUntil < now) this.memory.delete(k);
    }
    const entry = this.memory.get(id) ?? { gateUntil: 0, count: 0 };
    entry.count += 1;
    if (now < entry.gateUntil) {
      this.memory.set(id, entry);
      return { won: false, count: entry.count };
    }
    const count = entry.count;
    this.memory.set(id, { gateUntil: now + windowMs, count: 0 });
    return { won: true, count };
  }

  /** How many of this kind in the current ceiling window, this one included. */
  private async countInWindow(kind: OpsAlertKind): Promise<number> {
    const window = Math.floor(this.now() / EVERY_OCCURRENCE_WINDOW_MS);
    const id = `every:${kind}:${window}`;
    if (this.redis) {
      try {
        const c = this.redis.client;
        const n = await c.incr(`${REDIS_PREFIX}:${id}`);
        await c.pexpire(`${REDIS_PREFIX}:${id}`, EVERY_OCCURRENCE_WINDOW_MS * 2);
        return n;
      } catch {
        // Fall through to the in-process count.
      }
    }
    const entry = this.memory.get(id) ?? { gateUntil: 0, count: 0 };
    entry.count += 1;
    entry.gateUntil = (window + 1) * EVERY_OCCURRENCE_WINDOW_MS;
    this.memory.set(id, entry);
    return entry.count;
  }

  /**
   * The email: a title, severity and "what to do" for a person, the codes and ids in a
   * technical block for whoever investigates (ops-alert-render.ts). Every free-form value goes
   * through redactForOps; only the staff looked up below are named.
   */
  private render(
    alert: OpsAlert,
    count: number,
    at: string,
    people: OpsAlertPeople | null,
    ref: string,
    flood: FloodState = {},
  ): { subject: string; body: string; html: string } {
    const consoleUrl = this.config
      ? adminConsoleLink(this.config, OPS_ALERT_COPY[alert.kind].consolePath)
      : null;
    return renderOpsAlert({
      alert,
      count,
      at,
      appEnv: this.appEnv,
      people,
      consoleUrl,
      redact: redactForOps,
      ref,
      ...flood,
    });
  }

  /**
   * The staff an alert is about, by name and email.
   *
   * Only back-office accounts, and only in the alerts that are about back-office power (a
   * change of access, an MFA lockout): the people who decide who holds power are told who holds
   * it. A customer is never looked up, and an account that is not staff stays an id in the
   * technical block. Bounded and never throws: a slow or broken database costs the names, never
   * the alert.
   */
  private async lookupPeople(alert: OpsAlert): Promise<OpsAlertPeople | null> {
    if (!this.prisma || (!alert.access && !alert.staffUserId)) return null;
    const run = async (): Promise<OpsAlertPeople> => {
      const subjectId = alert.access?.subjectUserId ?? alert.staffUserId ?? null;
      // The subject of an access change was staff a moment ago even when the change removed it.
      const subjectWasStaff = Boolean(alert.access) || Boolean(alert.staffUserId);
      let subject = subjectId ? await this.staffPerson(subjectId, subjectWasStaff) : null;
      /*
        Granting access writes the role, then the duties in a second step (AdminStaffService
        .grantAccess -> setPermissions), and the alert is raised between the two. Read once more
        after a moment so "Staff Access Granted" lists the duties that were granted with it.
      */
      if (
        alert.access?.action === 'ADMIN_ROLE_GRANTED' &&
        subject &&
        !subject.superAdmin &&
        subject.duties.length === 0
      ) {
        await this.settle(GRANT_SETTLE_MS);
        subject = (await this.staffPerson(subjectId as string, true)) ?? subject;
      }
      const actorId = alert.access?.actorUserId ?? null;
      const actor = actorId ? await this.staffPerson(actorId, false) : null;
      return { subject, actor };
    };
    try {
      return await Promise.race([
        run(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), PEOPLE_LOOKUP_MS).unref?.()),
      ]);
    } catch (err) {
      this.logger.warn(
        `Ops alert ${alert.kind}: staff names unavailable (${
          err instanceof Error ? redactForOps(err.message) : 'unknown error'
        }); sending ids only.`,
      );
      return null;
    }
  }

  /** Overridden in tests. */
  private settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  private async staffPerson(userId: string, knownStaff: boolean): Promise<StaffPerson | null> {
    const user = await this.prisma!.user.findUnique({
      where: { id: userId },
      select: {
        fullName: true,
        email: true,
        roles: true,
        status: true,
        adminGrants: { select: { permission: true } },
      },
    });
    if (!user) return null;
    const roles = user.roles as string[];
    const staff = roles.includes('ADMIN') || roles.includes('SUPER_ADMIN');
    const duties = user.adminGrants.map((g) => String(g.permission));
    // Not staff now and not known to have been: a customer, so not named.
    if (!staff && duties.length === 0 && !knownStaff) return null;
    return {
      name: user.fullName?.trim() || 'Name not set',
      email: user.email,
      superAdmin: roles.includes('SUPER_ADMIN'),
      staff,
      suspended: String(user.status) === 'SUSPENDED',
      duties,
    };
  }

  /**
   * One send per recipient; a failed send is logged and the rest still go.
   *
   * Each accepted send is logged with the provider's message id. Without it a delivered alert
   * left no trace that could be joined to anything: SES published Send and Delivery events for
   * it, and nothing in our log named the message they were about.
   */
  private async send(
    kind: OpsAlertKind,
    subject: string,
    body: string,
    html: string,
  ): Promise<{ delivered: number; messageIds: (string | null)[] }> {
    const messageIds: (string | null)[] = [];
    if (!this.transport || this.recipients.length === 0) return { delivered: 0, messageIds };
    let delivered = 0;
    for (const toEmail of this.recipients) {
      try {
        const outcome = await this.transport.send({
          /*
            Not a NotificationType: this message never enters the notification pipeline, so it
            has no template, preference or consent row. The transports read `type` only to
            label a log line.
          */
          type: 'OPS_ALERT' as NotificationType,
          channel: 'email',
          locale: 'en',
          toEmail,
          subject,
          body,
          // The same message as `body`, laid out (ops-alert-render.ts); the text stays the
          // fallback for clients that show only text.
          html,
          payload: {},
          // So the delivery events SES publishes for it are recognised as an ops alert's.
          emailTags: { [OPS_ALERT_TAG]: OPS_ALERT_TAG_VALUE, [OPS_ALERT_KIND_TAG]: kind },
        });
        const messageId = outcome?.providerMessageId ?? null;
        messageIds.push(messageId);
        delivered += 1;
        this.logger.log(
          `Ops alert ${kind} sent via ${this.transport.name} ` +
            `messageId=${messageId ?? 'none'} to=${maskOpsRecipient(toEmail)}`,
        );
      } catch (err) {
        this.logger.error(
          `Ops alert email could not be sent (${this.transport.name}): ${
            err instanceof Error ? redactForOps(err.message) : 'unknown error'
          } kind=${kind} messageId=null to=${maskOpsRecipient(toEmail)}`,
        );
      }
    }
    return { delivered, messageIds };
  }

  private async markLast(at: string, kind: OpsAlertKind): Promise<void> {
    this.memoryLast = { at, kind };
    try {
      await this.redis?.client.set(LAST_KEY, JSON.stringify({ at, kind }));
    } catch {
      // Status falls back to the in-process value.
    }
  }
}
