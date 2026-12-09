import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BACKUP_ALERT_ENTITY,
  BACKUP_ALERT_RAISED_ACTION,
  BACKUP_ALERT_RESOLVED_ACTION,
  BackupAlertService,
  decideBackupAlert,
  evaluateBackupProblems,
  reasonCode,
  signatureOf,
  type BackupEvidence,
} from './backup-alert.service';
import {
  BACKUP_EVIDENCE_ACTION,
  BACKUP_FAILED_EVIDENCE_ACTION,
  OFFSITE_BACKUP_EVIDENCE_ACTION,
  OFFSITE_FAILED_EVIDENCE_ACTION,
  OPS_EVIDENCE_ENTITY,
} from './backup-freshness';
import { OpsAlertService } from './alerts/ops-alert.service';
import { classifyBackupFailure, recordBackupFailure } from '../../prisma/backup';
import type { PrismaService } from '../prisma/prisma.service';

/** The subject without its incident reference (" - OPS-7K3Q2M"), which a hash makes vary. */
const stripRef = (subject: string) => subject.replace(/ - OPS-[0-9A-Z]{6}$/, '');

/**
 * The backup alert monitor: when it mails, when it stays quiet, and what a mail may contain.
 *
 * No email leaves this file (a recording fake transport stands in for SES) and no database is
 * touched (AuditLog is an in-memory array that honours the two queries the monitor makes).
 */

const H = 3_600_000;
const T0 = new Date('2026-11-20T02:00:00.000Z').getTime();

type Row = {
  action: string;
  entityType: string;
  entityId: string | null;
  metadata: unknown;
  createdAt: Date;
};

function fakePrisma(rows: Row[], opts: { failReads?: boolean; failWrites?: boolean } = {}) {
  const auditLog = {
    findFirst: jest.fn(
      async (q: { where: { action: string | { in: string[] }; entityType: string } }) => {
        if (opts.failReads)
          throw Object.assign(new Error('db down'), { name: 'PrismaClientInitializationError' });
        const actions = typeof q.where.action === 'string' ? [q.where.action] : q.where.action.in;
        const hit = rows
          .filter((r) => actions.includes(r.action) && r.entityType === q.where.entityType)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
        return hit ? { ...hit } : null;
      },
    ),
    create: jest.fn(async ({ data }: { data: Omit<Row, 'createdAt'> }) => {
      if (opts.failWrites) throw new Error('write refused');
      rows.push({ ...data, createdAt: new Date(clock.now) });
      return data;
    }),
  };
  return { auditLog } as unknown as PrismaService & { auditLog: typeof auditLog };
}

const clock = { now: T0 };

function fakeTransport(failing = { on: false }) {
  const sent: { toEmail: string; subject: string; body: string }[] = [];
  return {
    sent,
    transport: {
      name: 'ses',
      send: jest.fn(async (m: { toEmail: string; subject: string; body: string }) => {
        if (failing.on) throw new Error('SES throttled');
        sent.push(m);
        return { provider: 'ses' };
      }),
    },
  };
}

function config(extra: Record<string, string> = {}) {
  const values: Record<string, string> = {
    APP_ENV: 'PRODUCTION',
    OPS_ALERT_EMAILS: 'ops@example.com',
    BACKUP_OFFSITE_BUCKET: 'eticketsgo-recovery',
    ...extra,
  };
  return { get: (k: string) => values[k] } as unknown as ConfigService;
}

function setup(
  opts: {
    rows?: Row[];
    env?: Record<string, string>;
    failing?: { on: boolean };
    failReads?: boolean;
    failWrites?: boolean;
    noRecipients?: boolean;
  } = {},
) {
  const rows = opts.rows ?? [];
  const prisma = fakePrisma(rows, opts);
  const { sent, transport } = fakeTransport(opts.failing);
  const cfg = config({ ...(opts.noRecipients ? { OPS_ALERT_EMAILS: '' } : {}), ...opts.env });
  // No Redis: the alert service falls back to its in-process throttle, on the test clock.
  const alerts = new OpsAlertService(cfg, transport as never, undefined, () => clock.now);
  const svc = new BackupAlertService(prisma, cfg, alerts);
  const check = () => svc.check(new Date(clock.now));
  return { rows, prisma, sent, svc, check, transport };
}

const evidence = (action: string, hoursAgo: number, metadata: unknown = {}): Row => ({
  action,
  entityType: OPS_EVIDENCE_ENTITY,
  entityId: 'etg-production-x.dump',
  metadata,
  createdAt: new Date(clock.now - hoursAgo * H),
});
const healthyRows = () => [
  evidence(BACKUP_EVIDENCE_ACTION, 2),
  evidence(OFFSITE_BACKUP_EVIDENCE_ACTION, 2),
];
const stateRows = (rows: Row[]) => rows.filter((r) => r.entityType === BACKUP_ALERT_ENTITY);

beforeEach(() => {
  clock.now = T0;
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('evaluateBackupProblems (pure)', () => {
  const now = new Date(T0);
  const at = (h: number, metadata: unknown = {}) => ({
    createdAt: new Date(T0 - h * H),
    metadata,
  });
  const base: BackupEvidence = {
    localOk: at(2),
    localFailed: null,
    offsiteOk: at(2),
    offsiteFailed: null,
  };
  const prod = { required: true, offsiteConfigured: true };

  it('fresh local and off-site copies: no problems', () => {
    expect(evaluateBackupProblems(base, now, prod)).toEqual([]);
  });

  it('a failure AFTER the newest success is a problem, even inside the freshness window', () => {
    const p = evaluateBackupProblems(
      { ...base, localOk: at(24), localFailed: at(0.1, { reason: 'PG_DUMP_FAILED' }) },
      now,
      prod,
    );
    expect(p.map((x) => x.code)).toEqual(['LOCAL_FAILED']);
    expect(p[0].line).toContain('PG_DUMP_FAILED');
  });

  it('a failure BEFORE the newest success has cleared', () => {
    expect(evaluateBackupProblems({ ...base, localFailed: at(30) }, now, prod)).toEqual([]);
  });

  it('stale past the 26 h threshold, not at 25 h', () => {
    expect(evaluateBackupProblems({ ...base, localOk: at(25) }, now, prod)).toEqual([]);
    expect(
      evaluateBackupProblems({ ...base, localOk: at(27), offsiteOk: at(27) }, now, prod).map(
        (x) => x.code,
      ),
    ).toEqual(['LOCAL_STALE', 'OFFSITE_STALE']);
  });

  it('honours BACKUP_OFFSITE_MAX_AGE_HOURS the same way the ops health does', () => {
    const p = evaluateBackupProblems({ ...base, offsiteOk: at(10) }, now, {
      ...prod,
      offsiteMaxAgeHours: 8,
    });
    expect(p.map((x) => x.code)).toEqual(['OFFSITE_STALE']);
  });

  it('an off-site failure is reported, and the line says the local copy is unaffected', () => {
    const p = evaluateBackupProblems(
      { ...base, offsiteFailed: at(0.1, { reason: 'ACCESS_DENIED' }) },
      now,
      prod,
    );
    expect(p.map((x) => x.code)).toEqual(['OFFSITE_FAILED']);
    expect(p[0].line).toMatch(/ACCESS_DENIED.*local backup is unaffected/);
  });

  it('the off-site copy is ignored where no bucket is configured', () => {
    const p = evaluateBackupProblems({ ...base, offsiteOk: null, offsiteFailed: at(0.1) }, now, {
      required: true,
      offsiteConfigured: false,
    });
    expect(p).toEqual([]);
  });

  it('"never" is a problem only where backups are required (production)', () => {
    const empty: BackupEvidence = {
      localOk: null,
      localFailed: null,
      offsiteOk: null,
      offsiteFailed: null,
    };
    expect(
      evaluateBackupProblems(empty, now, { required: false, offsiteConfigured: true }),
    ).toEqual([]);
    expect(evaluateBackupProblems(empty, now, prod).map((x) => x.code)).toEqual([
      'LOCAL_STALE',
      'OFFSITE_STALE',
    ]);
  });

  it('a reason that is not a plain code is replaced, never echoed', () => {
    expect(reasonCode({ reason: 'postgres://user:pw@db:5432/x' })).toBe('UNKNOWN');
    expect(reasonCode({ reason: 'ACCESS_DENIED' })).toBe('ACCESS_DENIED');
    expect(reasonCode(null)).toBe('UNKNOWN');
  });
});

describe('decideBackupAlert (pure)', () => {
  const now = new Date(T0);
  const p = (code: 'LOCAL_FAILED' | 'OFFSITE_FAILED') => ({ code, line: code });
  const raised = (sig: string, hoursAgo: number) => ({
    raised: true,
    signature: sig,
    at: new Date(T0 - hoursAgo * H),
  });

  it('alerts on first problem, stays quiet on the same problem, reminds after 24 h', () => {
    expect(decideBackupAlert([p('LOCAL_FAILED')], null, now, 24)).toBe('alert');
    expect(decideBackupAlert([p('LOCAL_FAILED')], raised('LOCAL_FAILED', 1), now, 24)).toBe('none');
    expect(decideBackupAlert([p('LOCAL_FAILED')], raised('LOCAL_FAILED', 24), now, 24)).toBe(
      'remind',
    );
  });

  it('alerts again when the SET of problems changes', () => {
    expect(
      decideBackupAlert(
        [p('LOCAL_FAILED'), p('OFFSITE_FAILED')],
        raised('LOCAL_FAILED', 1),
        now,
        24,
      ),
    ).toBe('alert');
  });

  it('recovers only after an alert, and is silent when nothing was ever wrong', () => {
    expect(decideBackupAlert([], raised('LOCAL_FAILED', 1), now, 24)).toBe('recover');
    expect(decideBackupAlert([], null, now, 24)).toBe('none');
    expect(decideBackupAlert([], { raised: false, signature: 'healthy', at: now }, now, 24)).toBe(
      'none',
    );
  });

  it('the signature ignores order and duplicates', () => {
    expect(signatureOf([p('OFFSITE_FAILED'), p('LOCAL_FAILED'), p('LOCAL_FAILED')])).toBe(
      'LOCAL_FAILED+OFFSITE_FAILED',
    );
  });
});

describe('BackupAlertService.check - the whole cycle', () => {
  it('healthy: no email, no state row', async () => {
    const t = setup({ rows: healthyRows() });
    expect(await t.check()).toEqual({ action: 'healthy', problems: [] });
    expect(t.sent).toHaveLength(0);
    expect(stateRows(t.rows)).toHaveLength(0);
  });

  it('nightly R2 failures: alert, silence, escalation when overdue, daily reminder, one recovery', async () => {
    // Night 0 (T0 - 24 h): everything uploaded.
    const t = setup({
      rows: [evidence(BACKUP_EVIDENCE_ACTION, 24), evidence(OFFSITE_BACKUP_EVIDENCE_ACTION, 24)],
    });
    const every15 = async (hours: number, expected: string) => {
      for (let i = 0; i < hours * 4; i++) {
        clock.now += 15 * 60_000;
        expect((await t.check()).action).toBe(expected);
      }
    };
    const night = (ok: boolean) => {
      t.rows.push(evidence(BACKUP_EVIDENCE_ACTION, 0));
      t.rows.push(
        ok
          ? evidence(OFFSITE_BACKUP_EVIDENCE_ACTION, 0)
          : evidence(OFFSITE_FAILED_EVIDENCE_ACTION, 0, { reason: 'ACCESS_DENIED' }),
      );
    };

    // Night 1, 02:00: local backup fine, R2 upload refused.
    night(false);
    clock.now += 15 * 60_000;
    expect((await t.check()).action).toBe('alerted');
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].toEmail).toBe('ops@example.com');
    expect(stripRef(t.sent[0].subject)).toBe(
      '[ETicketsGo PRODUCTION] Off-site (R2) backup upload failed',
    );
    expect(t.sent[0].body).toContain('ACCESS_DENIED');
    expect(stateRows(t.rows).map((r) => r.action)).toEqual([BACKUP_ALERT_RAISED_ACTION]);

    // Every fifteen minutes after that: silence, while the last good copy is within 26 h...
    await every15(1.75, 'suppressed'); // to 04:00, exactly 26 h: not yet stale
    // ...then it passes 26 h: the problem set grew, so one escalation, at 04:15.
    await every15(0.25, 'alerted');
    expect(t.sent).toHaveLength(2);
    expect(stripRef(t.sent[1].subject)).toBe('[ETicketsGo PRODUCTION] 2 database backup problems');

    // Silence for the rest of the day, through night 2 failing the same way...
    await every15(21.75, 'suppressed'); // to night 2, 02:00
    night(false);
    await every15(2, 'suppressed'); // to 04:00
    // ...and exactly one reminder a day after the escalation.
    clock.now += 15 * 60_000;
    expect((await t.check()).action).toBe('reminded');
    expect(t.sent).toHaveLength(3);
    expect(t.sent[2].subject).toContain('Still failing');

    // The fix lands; the next nightly run uploads: one recovery email, then quiet.
    night(true);
    clock.now += 15 * 60_000;
    expect((await t.check()).action).toBe('recovered');
    expect(t.sent).toHaveLength(4);
    expect(stripRef(t.sent[3].subject)).toBe(
      '[ETicketsGo PRODUCTION] Database backups are healthy again',
    );
    expect(t.sent[3].body).toContain('OFFSITE_FAILED, OFFSITE_STALE');
    expect(stateRows(t.rows).at(-1)!.action).toBe(BACKUP_ALERT_RESOLVED_ACTION);

    await every15(2, 'healthy');
    expect(t.sent).toHaveLength(4);
  });

  it('a local backup failure is alerted the same morning, not a day later', async () => {
    const t = setup({ rows: healthyRows() });
    clock.now += 22 * H; // yesterday's backup is 24 h old, still inside 26 h
    t.rows.push(evidence(BACKUP_FAILED_EVIDENCE_ACTION, 0, { reason: 'PG_DUMP_FAILED' }));
    clock.now += 15 * 60_000;
    const r = await t.check();
    expect(r).toEqual({ action: 'alerted', problems: ['LOCAL_FAILED'] });
    expect(t.sent[0].subject).toContain('Database backup failed');
  });

  it('staleness alone (no failure row - the database was unreachable) still alerts', async () => {
    const t = setup({ rows: healthyRows() });
    clock.now += 27 * H;
    const r = await t.check();
    expect(r.action).toBe('alerted');
    expect(r.problems).toEqual(['LOCAL_STALE', 'OFFSITE_STALE']);
    expect(stripRef(t.sent[0].subject)).toBe('[ETicketsGo PRODUCTION] 2 database backup problems');
  });

  it('a second problem joining the first is a new alert (the set changed)', async () => {
    const t = setup({ rows: healthyRows() });
    t.rows.push(evidence(OFFSITE_FAILED_EVIDENCE_ACTION, 0, { reason: 'HTTP_503' }));
    expect((await t.check()).action).toBe('alerted');
    clock.now += 27 * H;
    expect((await t.check()).action).toBe('alerted');
    expect(t.sent).toHaveLength(2);
  });

  it('state survives a restart: a new service instance does not mail the same problem again', async () => {
    const t = setup({ rows: healthyRows() });
    t.rows.push(evidence(OFFSITE_FAILED_EVIDENCE_ACTION, 0, { reason: 'HTTP_503' }));
    expect((await t.check()).action).toBe('alerted');
    const restarted = setup({ rows: t.rows });
    clock.now += 60 * 60_000;
    expect((await restarted.check()).action).toBe('suppressed');
    expect(restarted.sent).toHaveLength(0);
  });
});

describe('BackupAlertService.check - failure handling', () => {
  it('SES refuses: no state row, so the next check retries and the alert is not lost', async () => {
    const failing = { on: true };
    const t = setup({ rows: healthyRows(), failing });
    t.rows.push(evidence(BACKUP_FAILED_EVIDENCE_ACTION, 0, { reason: 'PG_DUMP_FAILED' }));
    expect((await t.check()).action).toBe('undelivered');
    expect(stateRows(t.rows)).toHaveLength(0);

    failing.on = false;
    clock.now += 15 * 60_000;
    expect((await t.check()).action).toBe('alerted');
    expect(t.sent).toHaveLength(1);
  });

  it('the database cannot be read: no email, no throw, action unknown', async () => {
    const t = setup({ rows: healthyRows(), failReads: true });
    await expect(t.check()).resolves.toEqual({ action: 'unknown', problems: [] });
    expect(t.transport.send).not.toHaveBeenCalled();
  });

  it('the state row cannot be written: the check still resolves (worst case one repeat email)', async () => {
    const t = setup({ rows: healthyRows(), failWrites: true });
    t.rows.push(evidence(OFFSITE_FAILED_EVIDENCE_ACTION, 0, { reason: 'HTTP_503' }));
    await expect(t.check()).resolves.toMatchObject({ action: 'alerted' });
  });

  it('no recipients configured: logged once, state recorded, no repeated log spam', async () => {
    const t = setup({ rows: healthyRows(), noRecipients: true });
    t.rows.push(evidence(OFFSITE_FAILED_EVIDENCE_ACTION, 0, { reason: 'HTTP_503' }));
    expect((await t.check()).action).toBe('alerted');
    expect(t.transport.send).not.toHaveBeenCalled();
    clock.now += 15 * 60_000;
    expect((await t.check()).action).toBe('suppressed');
  });

  it('BACKUP_ALERTS_ENABLED=false turns it off without reading anything', async () => {
    const t = setup({ rows: healthyRows(), env: { BACKUP_ALERTS_ENABLED: 'false' } });
    expect(await t.check()).toEqual({ action: 'disabled', problems: [] });
    expect(t.prisma.auditLog.findFirst).not.toHaveBeenCalled();
  });

  it('without the alert service it logs and still records state', async () => {
    const rows = healthyRows();
    rows.push(evidence(OFFSITE_FAILED_EVIDENCE_ACTION, 0, { reason: 'HTTP_503' }));
    const svc = new BackupAlertService(fakePrisma(rows), config());
    expect((await svc.check(new Date(clock.now))).action).toBe('alerted');
    expect(stateRows(rows)).toHaveLength(1);
  });
});

describe('what an alert email may contain', () => {
  it('times, ages and codes only: no metadata text, key, credential or recipient leaks in', async () => {
    const t = setup({ rows: healthyRows() });
    t.rows.push(
      evidence(OFFSITE_FAILED_EVIDENCE_ACTION, 0, {
        reason: 'AKIAABCDEFGHIJKLMNOP secret=abc postgres://u:p@h/db',
        key: 'etg-db-backups/production/x.dump.enc',
      }),
    );
    await t.check();
    const mail = `${t.sent[0].subject}\n${t.sent[0].body}`;
    expect(mail).toContain('reason UNKNOWN');
    expect(mail).not.toMatch(/AKIA|secret=|postgres:\/\/|etg-db-backups|ops@example\.com/);
    // ASCII only (house rule for operator-facing copy).
    expect(/^[\x20-\x7e\n]*$/.test(mail)).toBe(true);
    expect(mail).toContain('Ticket sales and customer payments are not affected');
  });
});

describe('the db-seed side (prisma/backup.ts)', () => {
  it('classifies local failures into fixed codes', () => {
    expect(
      classifyBackupFailure(new Error('pg_dump failed: could not connect to db.internal')),
    ).toBe('PG_DUMP_FAILED');
    expect(classifyBackupFailure(new Error('DATABASE_URL is not set; cannot take a backup.'))).toBe(
      'NO_DATABASE_URL',
    );
    expect(classifyBackupFailure(new Error('Backup directory /backups does not exist'))).toBe(
      'NO_BACKUP_DIRECTORY',
    );
    expect(classifyBackupFailure(new Error('pg_dump produced no output.'))).toBe('EMPTY_DUMP');
    expect(classifyBackupFailure(new Error('The dump could not be read back by pg_restore'))).toBe(
      'UNREADABLE_DUMP',
    );
    expect(classifyBackupFailure('weird')).toBe('UNKNOWN');
  });

  it('recording a failure never throws, even with no database at all', () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      expect(recordBackupFailure('PG_DUMP_FAILED')).toBe(false);
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  });
});
