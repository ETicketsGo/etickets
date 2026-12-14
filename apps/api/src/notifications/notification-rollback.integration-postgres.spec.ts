import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadDatabaseUrl, newClient, type Client } from '../payouts/payout-scoping.fixture';

/**
 * integration-real-postgres: rolling back across a new NotificationType.
 *
 * An older release cannot read a Notification row whose type it does not know: Prisma throws on
 * the enum value, so the feed, delivery retries and the ops console break after a rollback.
 * `scripts/deploy/rollback/notification-types-park.sql` moves those rows aside before the
 * rollback; `notification-types-unpark.sql` puts them back after rolling forward. This runs both
 * against a real database and proves the round trip is exact, and that the park list keeps up
 * with the migrations.
 */
const ROLLBACK_DIR = resolve(__dirname, '../../../../scripts/deploy/rollback');
const MIGRATIONS_DIR = resolve(__dirname, '../../prisma/migrations');
const PARK = readFileSync(resolve(ROLLBACK_DIR, 'notification-types-park.sql'), 'utf8');
const UNPARK = readFileSync(resolve(ROLLBACK_DIR, 'notification-types-unpark.sql'), 'utf8');

/** The statements of a psql script, without comments, meta-commands, BEGIN or COMMIT. */
function statements(sql: string): string[] {
  const body = sql
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith('--') && !l.trim().startsWith('\\'))
    .join('\n');
  return body
    .split(/;\s*\n/)
    .map((s) => s.trim().replace(/;$/, ''))
    .filter((s) => s && !/^(BEGIN|COMMIT)$/i.test(s));
}

/** Run a script as it runs in psql: one transaction, the final SELECT returned. */
async function runScript(db: Client, sql: string) {
  const parts = statements(sql);
  return db.$transaction(async (tx: Client) => {
    let last: unknown[] = [];
    for (const s of parts) {
      if (/^SELECT/i.test(s)) last = await tx.$queryRawUnsafe(s);
      else await tx.$executeRawUnsafe(s);
    }
    return last as Array<{ check: string; n: bigint | number }>;
  });
}

function parkedTypes(): string[] {
  const block = PARK.slice(PARK.indexOf('INSERT INTO park_types'));
  const values = block.slice(0, block.indexOf(';'));
  return [...values.matchAll(/\('([A-Z_]+)'\)/g)].map((m) => m[1]);
}

describe('notification rollback park list', () => {
  it('names every NotificationType a migration has added since 2026-11-25', () => {
    const added = readdirSync(MIGRATIONS_DIR)
      .filter((d) => d >= '20261125')
      .flatMap((d) => {
        let sql = '';
        try {
          sql = readFileSync(resolve(MIGRATIONS_DIR, d, 'migration.sql'), 'utf8');
        } catch {
          return [];
        }
        return [
          ...sql.matchAll(
            /ALTER TYPE "NotificationType" ADD VALUE (?:IF NOT EXISTS )?'([A-Z_]+)'/g,
          ),
        ].map((m) => m[1]);
      });
    expect(added.length).toBeGreaterThan(0);
    expect(parkedTypes()).toEqual(expect.arrayContaining(added));
  });
});

describe('integration-real-postgres: notification rollback park / unpark', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  const stamp = `nrb-${Date.now()}`;
  let userId = '';
  const ids: Record<string, string> = {};

  const snapshot = async () =>
    (db!.$queryRawUnsafe as (q: string, ...v: unknown[]) => Promise<Array<{ j: unknown }>>)(
      `SELECT to_jsonb(n) AS j FROM "Notification" n WHERE n."toEmail" = $1 ORDER BY n.id`,
      `${stamp}@example.test`,
    );
  const deliveries = async () =>
    (db!.$queryRawUnsafe as (q: string, ...v: unknown[]) => Promise<Array<{ j: unknown }>>)(
      `SELECT to_jsonb(d) AS j FROM "NotificationDelivery" d WHERE d."notificationId" = ANY($1) ORDER BY d.id`,
      Object.values(ids),
    );
  const preferences = async () =>
    (db!.$queryRawUnsafe as (q: string, ...v: unknown[]) => Promise<Array<{ j: unknown }>>)(
      `SELECT to_jsonb(p) AS j FROM "NotificationPreference" p WHERE p."userId" = $1 ORDER BY p.id`,
      userId,
    );

  beforeAll(async () => {
    if (!url) return;
    db = newClient(url);
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      console.warn('[integration-real-postgres] SKIPPED - DB unavailable');
      return;
    }
    const user = await db.user.create({
      data: { email: `${stamp}@example.test`, passwordHash: 'x', fullName: 'Rollback Test' },
    });
    userId = user.id;
    for (const type of ['PAYOUT_READY', 'LATE_PAYMENT_UPDATE', 'BOOKING_CONFIRMED']) {
      const n = await db.notification.create({
        data: {
          userId,
          type,
          channel: 'email',
          toEmail: `${stamp}@example.test`,
          payload: { amountMinor: 553_500, nested: { list: [1, 2, 3] } },
          status: 'SENT',
          sentAt: new Date('2026-11-30T10:00:00.123Z'),
          dedupeKey: `${stamp}-${type}`,
        },
      });
      ids[type] = n.id;
      await db.notificationDelivery.create({
        data: { notificationId: n.id, provider: 'ses', channel: 'email', attemptNumber: 1 },
      });
    }
    await db.notificationPreference.create({
      data: { userId, type: 'PAYOUT_PAID', channel: 'email', enabled: false },
    });
    await db.notificationPreference.create({
      data: { userId, type: 'BOOKING_CONFIRMED', channel: 'email', enabled: true },
    });
  });

  afterAll(async () => {
    if (!db) return;
    if (available && userId) {
      await db.notification.deleteMany({ where: { userId } }).catch(() => undefined);
      await db.notificationPreference.deleteMany({ where: { userId } }).catch(() => undefined);
      await db.user.delete({ where: { id: userId } }).catch(() => undefined);
    }
    await db.$disconnect();
  });

  it('parks only the new types, then restores every row exactly', async () => {
    if (!available) return;
    const before = { n: await snapshot(), d: await deliveries(), p: await preferences() };
    expect(before.n).toHaveLength(3);
    expect(before.d).toHaveLength(3);
    expect(before.p).toHaveLength(2);

    const report = await runScript(db!, PARK);
    expect(
      Number(
        report.find((r: { check: string; n: bigint | number }) => r.check.startsWith('live rows'))
          ?.n,
      ),
    ).toBe(0);

    // What the older release reads: no row of a type it does not know, the rest untouched.
    const live = await (
      db!.$queryRawUnsafe as (q: string, ...v: unknown[]) => Promise<Array<{ type: string }>>
    )(
      `SELECT type::text AS type FROM "Notification" WHERE "toEmail" = $1`,
      `${stamp}@example.test`,
    );
    expect(live.map((r) => r.type)).toEqual(['BOOKING_CONFIRMED']);
    expect(await deliveries()).toHaveLength(1);
    const prefs = await (
      db!.$queryRawUnsafe as (q: string, ...v: unknown[]) => Promise<Array<{ type: string }>>
    )(`SELECT type::text AS type FROM "NotificationPreference" WHERE "userId" = $1`, userId);
    expect(prefs.map((r) => r.type)).toEqual(['BOOKING_CONFIRMED']);

    // Parking twice is harmless.
    await runScript(db!, PARK);

    const restored = await runScript(db!, UNPARK);
    expect(restored.every((r: { n: bigint | number }) => Number(r.n) === 0)).toBe(true);
    expect(await snapshot()).toEqual(before.n);
    expect(await deliveries()).toEqual(before.d);
    expect(await preferences()).toEqual(before.p);
  });

  it('parks exit feedback (kinds the older support inbox cannot read) and restores it exactly', async () => {
    if (!available) return;
    const rows = async () =>
      (db!.$queryRawUnsafe as (q: string, ...v: unknown[]) => Promise<Array<{ j: unknown }>>)(
        `SELECT to_jsonb(f) AS j FROM "Feedback" f WHERE f."subject" = $1 ORDER BY f.id`,
        stamp,
      );
    for (const kind of ['EVENT_CHANGE', 'ACCOUNT_DELETION', 'CONTACT']) {
      await db!.feedback.create({
        data: { kind, subject: stamp, message: `m ${kind}`, status: 'CLOSED', metadata: { a: 1 } },
      });
    }
    const before = await rows();
    expect(before).toHaveLength(3);

    await runScript(db!, PARK);
    const live = await (
      db!.$queryRawUnsafe as (q: string, ...v: unknown[]) => Promise<Array<{ kind: string }>>
    )(`SELECT kind::text AS kind FROM "Feedback" WHERE subject = $1`, stamp);
    expect(live.map((r) => r.kind)).toEqual(['CONTACT']);

    await runScript(db!, UNPARK);
    expect(await rows()).toEqual(before);
    await db!.feedback.deleteMany({ where: { subject: stamp } });
  });
});
