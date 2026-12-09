import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { OpsAlertService, type OpsAlert } from './alerts/ops-alert.service';
import {
  BACKUP_EVIDENCE_ACTION,
  BACKUP_FAILED_EVIDENCE_ACTION,
  OFFSITE_BACKUP_EVIDENCE_ACTION,
  OFFSITE_FAILED_EVIDENCE_ACTION,
  OPS_EVIDENCE_ENTITY,
  evaluateBackupFreshness,
  evaluateOffsiteFreshness,
} from './backup-freshness';

/**
 * Emails the operations inbox when database backups fail or go stale, once, and again when they
 * recover.
 *
 * ── WHY IT EXISTS ─────────────────────────────────────────────────────────────────
 * The admin ops health already turns "degraded" for a stale backup, but somebody has to open it.
 * Production once went five nights without a backup while every run was green. This turns the
 * same evidence into an email through the alert service the platform already runs (SES, to
 * OPS_ALERT_EMAILS).
 *
 * ── WHAT IT READS ─────────────────────────────────────────────────────────────────
 * Only the evidence rows the backup run writes into AuditLog (entityType DatabaseBackup):
 * BACKUP_VERIFIED / BACKUP_FAILED for the local dump, BACKUP_OFFSITE_UPLOADED /
 * BACKUP_OFFSITE_FAILED for the off-platform copy. Freshness uses the same functions and the
 * same thresholds as the ops health (26 h unless BACKUP_MAX_AGE_HOURS /
 * BACKUP_OFFSITE_MAX_AGE_HOURS say otherwise), and the off-platform copy is judged only where
 * BACKUP_OFFSITE_BUCKET is set - exactly as the health does.
 *
 * ── WHEN IT MAILS ─────────────────────────────────────────────────────────────────
 * The last thing it told somebody is stored as an AuditLog row (BACKUP_ALERT_RAISED /
 * BACKUP_ALERT_RESOLVED), so a restart or a second worker does not forget it:
 * - problems appear, or the SET of problems changes  -> one alert;
 * - the same problems persist                         -> one reminder per BACKUP_ALERT_REMIND_HOURS (24);
 * - every problem clears after an alert               -> one recovery email.
 * The state row is written only when the email went out (or alerts are not configured and it was
 * logged), so an email SES refused is retried at the next check instead of being lost.
 *
 * ── WHAT IT NEVER DOES ────────────────────────────────────────────────────────────
 * It never throws (a check that cannot read returns 'unknown' and does nothing), never touches
 * a backup, and is called only from the worker's own scheduled job - not from any request path,
 * so it cannot slow or fail a purchase. The email carries times, ages and reason CODES; never a
 * row, a key, a credential or an error message.
 */
export const BACKUP_ALERT_ENTITY = 'DatabaseBackupAlert';
export const BACKUP_ALERT_RAISED_ACTION = 'BACKUP_ALERT_RAISED';
export const BACKUP_ALERT_RESOLVED_ACTION = 'BACKUP_ALERT_RESOLVED';
export const DEFAULT_BACKUP_ALERT_REMIND_HOURS = 24;

export type BackupProblemCode = 'LOCAL_FAILED' | 'LOCAL_STALE' | 'OFFSITE_FAILED' | 'OFFSITE_STALE';

export interface BackupProblem {
  code: BackupProblemCode;
  /** One plain-English line for the email. */
  line: string;
}

export type BackupAlertAction =
  | 'disabled'
  | 'unknown'
  | 'healthy'
  | 'alerted'
  | 'reminded'
  | 'recovered'
  | 'suppressed'
  | 'undelivered';

export interface BackupAlertReport {
  action: BackupAlertAction;
  problems: BackupProblemCode[];
}

interface EvidenceRow {
  createdAt: Date;
  metadata?: unknown;
}

export interface BackupEvidence {
  localOk: EvidenceRow | null;
  localFailed: EvidenceRow | null;
  offsiteOk: EvidenceRow | null;
  offsiteFailed: EvidenceRow | null;
}

export interface BackupAlertState {
  raised: boolean;
  signature: string;
  at: Date;
}

/** A reason code from the evidence row, or UNKNOWN. Anything that is not a code is dropped. */
export function reasonCode(metadata: unknown): string {
  const r = (metadata as { reason?: unknown } | null | undefined)?.reason;
  return typeof r === 'string' && /^[A-Z0-9_]{1,40}$/.test(r) ? r : 'UNKNOWN';
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : 'never');
const after = (a: EvidenceRow | null, b: EvidenceRow | null) =>
  Boolean(a && (!b || a.createdAt.getTime() > b.createdAt.getTime()));

/**
 * The problems in a set of evidence, newest rows only. Pure, so every rule is unit-tested.
 *
 * A failure counts until a LATER success: a run that failed at 02:00 is a problem even though
 * yesterday's backup is still inside the 26 h window, and stops being one when the next run
 * succeeds.
 */
export function evaluateBackupProblems(
  e: BackupEvidence,
  now: Date,
  opts: {
    required: boolean;
    offsiteConfigured: boolean;
    maxAgeHours?: number;
    offsiteMaxAgeHours?: number;
  },
): BackupProblem[] {
  const problems: BackupProblem[] = [];
  const local = evaluateBackupFreshness(e.localOk?.createdAt ?? null, now, {
    ...(opts.maxAgeHours ? { maxAgeHours: opts.maxAgeHours } : {}),
  });
  if (after(e.localFailed, e.localOk)) {
    problems.push({
      code: 'LOCAL_FAILED',
      line:
        `The scheduled local backup failed at ${iso(e.localFailed!.createdAt)} ` +
        `(reason ${reasonCode(e.localFailed!.metadata)}). Newest verified backup: ${iso(e.localOk?.createdAt)}.`,
    });
  }
  if (local.status === 'stale' || (opts.required && local.status === 'never')) {
    problems.push({
      code: 'LOCAL_STALE',
      line:
        local.status === 'never'
          ? 'There is no verified local backup on record.'
          : `The newest verified local backup is ${local.ageHours} h old (limit ${local.maxAgeHours} h).`,
    });
  }
  if (opts.offsiteConfigured) {
    const off = evaluateOffsiteFreshness(e.offsiteOk?.createdAt ?? null, now, {
      ...(opts.offsiteMaxAgeHours ? { maxAgeHours: opts.offsiteMaxAgeHours } : {}),
    });
    if (after(e.offsiteFailed, e.offsiteOk)) {
      problems.push({
        code: 'OFFSITE_FAILED',
        line:
          `The off-site (R2) upload failed at ${iso(e.offsiteFailed!.createdAt)} ` +
          `(reason ${reasonCode(e.offsiteFailed!.metadata)}). The local backup is unaffected.`,
      });
    }
    if (off.status === 'stale' || (opts.required && off.status === 'never')) {
      problems.push({
        code: 'OFFSITE_STALE',
        line:
          off.status === 'never'
            ? 'There is no off-site (R2) backup on record.'
            : `The newest off-site (R2) backup is ${off.ageHours} h old (limit ${off.maxAgeHours} h).`,
      });
    }
  }
  return problems;
}

/** What to do, given the problems now and what was last sent. Pure. */
export function decideBackupAlert(
  problems: BackupProblem[],
  last: BackupAlertState | null,
  now: Date,
  remindHours: number,
): 'none' | 'alert' | 'remind' | 'recover' {
  const signature = signatureOf(problems);
  const raised = last?.raised === true;
  if (problems.length === 0) return raised ? 'recover' : 'none';
  if (!raised || last!.signature !== signature) return 'alert';
  return now.getTime() - last!.at.getTime() >= remindHours * 3_600_000 ? 'remind' : 'none';
}

export function signatureOf(problems: BackupProblem[]): string {
  return [...new Set(problems.map((p) => p.code))].sort().join('+');
}

@Injectable()
export class BackupAlertService {
  private readonly logger = new Logger('BackupAlert');

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly alerts?: OpsAlertService,
  ) {}

  private num(name: string): number | undefined {
    const n = Number(this.config?.get<string>(name));
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }

  /** One check. Never throws. */
  async check(now: Date = new Date()): Promise<BackupAlertReport> {
    if ((this.config?.get<string>('BACKUP_ALERTS_ENABLED') ?? '').trim() === 'false') {
      return { action: 'disabled', problems: [] };
    }
    let evidence: BackupEvidence;
    let last: BackupAlertState | null;
    try {
      [evidence, last] = await Promise.all([this.readEvidence(), this.readState()]);
    } catch (err) {
      // Cannot read is not proof of a problem; the ops health reports it as 'unknown' too.
      this.logger.warn(`Backup alert check skipped: evidence unreadable (${(err as Error)?.name})`);
      return { action: 'unknown', problems: [] };
    }

    const appEnv = (this.config?.get<string>('APP_ENV') ?? '').toUpperCase();
    const problems = evaluateBackupProblems(evidence, now, {
      required:
        appEnv === 'PRODUCTION' || this.config?.get<string>('BACKUP_FRESHNESS_REQUIRED') === 'true',
      offsiteConfigured: Boolean(this.config?.get<string>('BACKUP_OFFSITE_BUCKET')?.trim()),
      maxAgeHours: this.num('BACKUP_MAX_AGE_HOURS'),
      offsiteMaxAgeHours: this.num('BACKUP_OFFSITE_MAX_AGE_HOURS'),
    });
    const codes = problems.map((p) => p.code);
    const decision = decideBackupAlert(
      problems,
      last,
      now,
      this.num('BACKUP_ALERT_REMIND_HOURS') ?? DEFAULT_BACKUP_ALERT_REMIND_HOURS,
    );
    if (decision === 'none') {
      return { action: problems.length ? 'suppressed' : 'healthy', problems: codes };
    }

    const alert =
      decision === 'recover'
        ? recoveredAlert(last!, evidence, now)
        : unhealthyAlert(problems, decision === 'remind', last);
    const sent = await this.send(alert);
    if (sent === 'retry') return { action: 'undelivered', problems: codes };

    await this.writeState(decision === 'recover' ? null : signatureOf(problems), codes);
    return {
      action: decision === 'recover' ? 'recovered' : decision === 'remind' ? 'reminded' : 'alerted',
      problems: codes,
    };
  }

  /** 'ok' when mailed, or when alerting is not configured (then the log line is the alert). */
  private async send(alert: OpsAlert): Promise<'ok' | 'retry'> {
    if (!this.alerts) {
      this.logger.error(`${alert.summary} (ops alerts unavailable in this process)`);
      return 'ok';
    }
    const r = await this.alerts.notify(alert);
    if (!r.raised) return 'retry';
    if (r.delivered > 0) return 'ok';
    const status = await this.alerts.status().catch(() => null);
    return status && !status.configured ? 'ok' : 'retry';
  }

  private latest(action: string, entityType = OPS_EVIDENCE_ENTITY) {
    return this.prisma.auditLog.findFirst({
      where: { action, entityType },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, metadata: true, action: true, entityId: true },
    });
  }

  private async readEvidence(): Promise<BackupEvidence> {
    const [localOk, localFailed, offsiteOk, offsiteFailed] = await Promise.all([
      this.latest(BACKUP_EVIDENCE_ACTION),
      this.latest(BACKUP_FAILED_EVIDENCE_ACTION),
      this.latest(OFFSITE_BACKUP_EVIDENCE_ACTION),
      this.latest(OFFSITE_FAILED_EVIDENCE_ACTION),
    ]);
    return { localOk, localFailed, offsiteOk, offsiteFailed };
  }

  private async readState(): Promise<BackupAlertState | null> {
    const row = await this.prisma.auditLog.findFirst({
      where: {
        entityType: BACKUP_ALERT_ENTITY,
        action: { in: [BACKUP_ALERT_RAISED_ACTION, BACKUP_ALERT_RESOLVED_ACTION] },
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, action: true, entityId: true },
    });
    if (!row) return null;
    return {
      raised: row.action === BACKUP_ALERT_RAISED_ACTION,
      signature: row.entityId ?? '',
      at: row.createdAt,
    };
  }

  /** Best effort: a failed write means the next check may mail once more, never zero times. */
  private async writeState(signature: string | null, codes: string[]): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          action: signature === null ? BACKUP_ALERT_RESOLVED_ACTION : BACKUP_ALERT_RAISED_ACTION,
          entityType: BACKUP_ALERT_ENTITY,
          entityId: signature ?? 'healthy',
          metadata: { problems: codes },
        },
      });
    } catch (err) {
      this.logger.error(`Backup alert state could not be recorded (${(err as Error)?.name})`);
    }
  }
}

const WHERE =
  'db-seed service logs on Railway: search for BACKUP_JSON and BACKUP_OFFSITE_FAILED. ' +
  'Admin console > Ops health shows the same backup status. Runbook: docs/ops/OFFSITE-BACKUP.md ' +
  'and docs/deployment/RAILWAY_BACKUP_RECOVERY.md. Ticket sales and customer payments are not ' +
  'affected by this alert.';

export function unhealthyAlert(
  problems: BackupProblem[],
  reminder: boolean,
  last: BackupAlertState | null,
): OpsAlert {
  const facts: Record<string, string> = {};
  problems.forEach((p, i) => (facts[`problem${i + 1}`] = p.line));
  if (reminder && last) facts.firstAlertedAt = last.at.toISOString();
  const head =
    problems.length === 1
      ? problemTitle(problems[0].code)
      : `${problems.length} database backup problems`;
  const summary = reminder ? `Still failing: ${head}` : head;
  return {
    kind: 'BACKUP_UNHEALTHY',
    key: signatureOf(problems),
    // The problem itself is the headline: "Still failing" and the count are what the reader needs.
    title: summary,
    summary,
    facts,
    where: WHERE,
  };
}

export function recoveredAlert(last: BackupAlertState, e: BackupEvidence, now: Date): OpsAlert {
  return {
    kind: 'BACKUP_RECOVERED',
    key: last.signature,
    title: 'Database backups are healthy again',
    summary: 'Database backups are healthy again',
    facts: {
      resolvedProblems: last.signature.split('+').join(', '),
      firstAlertedAt: last.at.toISOString(),
      newestLocalBackup: iso(e.localOk?.createdAt),
      newestOffsiteBackup: e.offsiteOk ? iso(e.offsiteOk.createdAt) : null,
      checkedAt: now.toISOString(),
    },
    where: 'No action needed. ' + WHERE,
  };
}

function problemTitle(code: BackupProblemCode): string {
  switch (code) {
    case 'LOCAL_FAILED':
      return 'Database backup failed';
    case 'LOCAL_STALE':
      return 'Database backup is overdue';
    case 'OFFSITE_FAILED':
      return 'Off-site (R2) backup upload failed';
    case 'OFFSITE_STALE':
      return 'Off-site (R2) backup is overdue';
  }
}
