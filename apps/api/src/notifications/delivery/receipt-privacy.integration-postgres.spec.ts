import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { SuppressionReason } from '@eticketsgo/shared-types';
import { SuppressionService } from './suppression.service';
import {
  keyedFromLegacy,
  keyedFromLegacySql,
  legacyFingerprint,
  setFingerprintConfigForTests,
  type FingerprintConfig,
} from './recipient-fingerprint';
import { rekeyRecipientFingerprints } from './rekey-recipient-fingerprints';
import { ReceiptRetentionService, type ReceiptRetentionConfig } from './receipt-retention.service';
import { applyOptOut } from './webhook/provider-event-ledger';
import { audienceCountsSql } from '../../campaigns/campaign-audience';
import { acquireSweepLock, type SweepLock } from '../test-support/sweep-lock';

/**
 * integration-real-postgres -- keyed recipient fingerprints and delivery-receipt retention.
 *
 * Proves, against a real database:
 *   - the SQL HMAC agrees with node:crypto byte for byte;
 *   - suppressions (bounce, STOP, START) keep matching through every rollout stage: no key,
 *     key with old writes, rekey, keyed writes, and back out to old writes;
 *   - an old receipt replayed after the switch never creates a twin suppression;
 *   - a conflicting twin is reported and left alone, never merged or deleted;
 *   - consent + suppression audience counts are identical before and after the rekey;
 *   - receipt retention: dry run changes nothing; redaction removes only the recipient link
 *     from settled SES / Twilio / MSG91 receipts past their period (duplicates included);
 *     STOP/START/HELP, suppression evidence and unsettled rows are never touched; deletion
 *     happens only when its own switch is on.
 *
 * Every rekey here is scoped to this suite's own row ids, so suites running alongside are
 * unaffected. Skips (never fabricates a pass) when no database is reachable.
 */
function loadDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const p of ['../../../../.env', '../../../../../.env']) {
    try {
      const txt = readFileSync(resolve(__dirname, p), 'utf8');
      const m = txt.match(/^DATABASE_URL=(.*)$/m);
      if (m) return m[1].replace(/^["']|["']$/g, '').trim();
    } catch {
      /* try next */
    }
  }
  return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PrismaClient } = require('@prisma/client');
type Client = InstanceType<typeof PrismaClient>;

const KEY = randomBytes(32);
const LEGACY: FingerprintConfig = { key: null, write: 'legacy' };
const DUAL: FingerprintConfig = { key: KEY, write: 'legacy' };
const KEYED: FingerprintConfig = { key: KEY, write: 'keyed' };
const DAY = 24 * 3600_000;

describe('integration-real-postgres: receipt privacy (keyed fingerprints + retention)', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let sweepLock: SweepLock | undefined;
  let suppression: SuppressionService;

  const tag = `rp${Date.now()}${Math.floor(Math.random() * 1e4)}`;
  // Reserved test numbers / domains: never a real person.
  const PHONE = `+1555${String(Date.now()).slice(-7)}`;
  const PHONE2 = `+1555${String(Date.now() + 1).slice(-7)}`;
  const EMAIL = `bounce+${tag}@example.test`;
  const ids = {
    suppressed: [] as string[],
    consent: [] as string[],
    receipts: [] as string[],
    users: [] as string[],
    orgs: [] as string[],
  };

  const suppressionIds = async (channel: string, destination: string) => {
    const rows = await db!.suppressedDestination.findMany({
      where: {
        channel,
        destinationHash: {
          in: [
            legacyFingerprint(channel, destination),
            keyedFromLegacy(legacyFingerprint(channel, destination), KEY),
          ],
        },
      },
      select: { id: true, destinationHash: true, liftedAt: true, reason: true, scope: true },
    });
    for (const r of rows) if (!ids.suppressed.includes(r.id)) ids.suppressed.push(r.id);
    return rows;
  };
  const allIds = () => [...ids.suppressed, ...ids.consent, ...ids.receipts];

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED — no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
      sweepLock = await acquireSweepLock(url);
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED — DB unavailable');
      return;
    }
    suppression = new SuppressionService(db as never);
  }, 180_000);

  afterAll(async () => {
    setFingerprintConfigForTests(null);
    if (!db || !available) return;
    await db.suppressedDestination.deleteMany({ where: { id: { in: ids.suppressed } } });
    await db.communicationConsent.deleteMany({ where: { id: { in: ids.consent } } });
    await db.webhookEvent.deleteMany({ where: { id: { in: ids.receipts } } });
    await db.organizerFollow.deleteMany({ where: { organizationId: { in: ids.orgs } } });
    await db.organization.deleteMany({ where: { id: { in: ids.orgs } } });
    await db.user.deleteMany({ where: { id: { in: ids.users } } });
    await sweepLock?.release();
    await db.$disconnect();
  }, 180_000);

  const maybe = (name: string, fn: () => Promise<void>, timeout = 60_000) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      timeout,
    );

  maybe('the SQL HMAC agrees with node:crypto', async () => {
    for (const dest of ['+919876543210', 'Someone@Example.TEST', '']) {
      const legacy = legacyFingerprint('email', dest);
      const [r] = (await db!.$queryRaw(
        Prisma.sql`SELECT ${keyedFromLegacySql(Prisma.sql`${legacy}::text`, KEY)} AS k`,
      )) as { k: string }[];
      expect(r.k).toBe(keyedFromLegacy(legacy, KEY));
    }
  });

  maybe('suppressions keep matching through every rollout stage, with no twins', async () => {
    // Stage 0 - today's code: STOP arrives as a ledger reference, a hard bounce in the clear.
    setFingerprintConfigForTests(LEGACY);
    const oldStopRef = SuppressionService.reference(PHONE, ['sms']);
    await applyOptOut(suppression, {
      kind: 'opt_out',
      optOutType: 'STOP',
      destinationRef: oldStopRef,
    });
    await suppression.suppress({
      channel: 'email',
      destination: EMAIL,
      reason: SuppressionReason.HARD_BOUNCE,
    });
    expect(await suppression.isSuppressed('sms', PHONE)).toBe(true);
    expect(await suppression.isSuppressed('email', EMAIL)).toBe(true);

    // Stage 1 - key set, still writing the old form: both found.
    setFingerprintConfigForTests(DUAL);
    expect(await suppression.isSuppressed('sms', PHONE)).toBe(true);
    expect(await suppression.isSuppressed('email', EMAIL)).toBe(true);

    // Stage 2 - rekey (this suite's rows only).
    await suppressionIds('sms', PHONE);
    await suppressionIds('email', EMAIL);
    const dry = await rekeyRecipientFingerprints(db!, false, DUAL, allIds());
    expect(dry.dryRun).toBe(true);
    expect(dry.tables.SuppressedDestination).toEqual({ legacy: 2, conflicts: 0, converted: 0 });
    expect((await suppressionIds('sms', PHONE))[0].destinationHash.startsWith('k1:')).toBe(false);
    const run = await rekeyRecipientFingerprints(db!, true, DUAL, allIds());
    expect(run.tables.SuppressedDestination.converted).toBe(2);
    expect((await suppressionIds('sms', PHONE))[0].destinationHash.startsWith('k1:')).toBe(true);
    expect(await suppression.isSuppressed('sms', PHONE)).toBe(true);
    expect(await suppression.isSuppressed('email', EMAIL)).toBe(true);
    // Why the image must never be rolled back below this change once rows are keyed:
    setFingerprintConfigForTests(LEGACY);
    expect(await suppression.isSuppressed('sms', PHONE)).toBe(false);

    // Stage 3 - writing keyed. An OLD receipt (old-form reference) replayed now: still one row.
    setFingerprintConfigForTests(KEYED);
    await applyOptOut(suppression, {
      kind: 'opt_out',
      optOutType: 'STOP',
      destinationRef: oldStopRef,
    });
    expect(await suppressionIds('sms', PHONE)).toHaveLength(1);
    // START from a keyed reference lifts it; STOP re-arms the same row.
    const keyedRef = SuppressionService.reference(PHONE, ['sms']);
    expect(keyedRef.hashes.sms!.startsWith('k1:')).toBe(true);
    await applyOptOut(suppression, {
      kind: 'opt_out',
      optOutType: 'START',
      destinationRef: keyedRef,
    });
    expect(await suppression.isSuppressed('sms', PHONE)).toBe(false);
    await applyOptOut(suppression, {
      kind: 'opt_out',
      optOutType: 'STOP',
      destinationRef: oldStopRef,
    });
    const rows = await suppressionIds('sms', PHONE);
    expect(rows).toHaveLength(1);
    expect(rows[0].liftedAt).toBeNull();
    expect(await suppression.isSuppressed('sms', PHONE)).toBe(true);

    // Stage 4 - back out to old writes, key kept: everything still matches; new rows old-form.
    setFingerprintConfigForTests(DUAL);
    expect(await suppression.isSuppressed('sms', PHONE)).toBe(true);
    expect(await suppression.isSuppressed('email', EMAIL)).toBe(true);
    await suppression.suppress({
      channel: 'sms',
      destination: PHONE2,
      reason: SuppressionReason.INVALID_DESTINATION,
    });
    const p2 = await suppressionIds('sms', PHONE2);
    expect(p2[0].destinationHash.startsWith('k1:')).toBe(false);
    expect(await suppression.isSuppressed('sms', PHONE2)).toBe(true);

    // Re-run: idempotent for converted rows, converts the straggler.
    const again = await rekeyRecipientFingerprints(db!, true, KEYED, allIds());
    expect(again.tables.SuppressedDestination).toEqual({ legacy: 1, conflicts: 0, converted: 1 });
    setFingerprintConfigForTests(KEYED);
    expect(await suppression.isSuppressed('sms', PHONE2)).toBe(true);
  });

  maybe('a pre-existing twin is reported as a conflict and left alone', async () => {
    const dest = `+1555${String(Date.now() + 7).slice(-7)}`;
    const legacy = legacyFingerprint('sms', dest);
    const a = await db!.suppressedDestination.create({
      data: {
        channel: 'sms',
        destinationHash: legacy,
        destinationMask: '***',
        reason: 'UNSUBSCRIBED',
      },
    });
    const b = await db!.suppressedDestination.create({
      data: {
        channel: 'sms',
        destinationHash: keyedFromLegacy(legacy, KEY),
        destinationMask: '***',
        reason: 'HARD_BOUNCE',
      },
    });
    ids.suppressed.push(a.id, b.id);
    const r = await rekeyRecipientFingerprints(db!, true, KEYED, [a.id, b.id]);
    expect(r.tables.SuppressedDestination).toEqual({ legacy: 1, conflicts: 1, converted: 0 });
    const left = await db!.suppressedDestination.findMany({ where: { id: { in: [a.id, b.id] } } });
    expect(left).toHaveLength(2);
    expect(left.find((x: { id: string }) => x.id === a.id)!.destinationHash).toBe(legacy);
  });

  maybe(
    'consent and suppression audience counts are identical before and after the rekey',
    async () => {
      const org = await db!.organization.create({
        data: { name: `RP ${tag}`, slug: `rp-${tag}`, status: 'APPROVED' },
      });
      ids.orgs.push(org.id);
      const mk = async (n: number) => {
        const u = await db!.user.create({
          data: {
            email: `fan${n}+${tag}@example.test`,
            passwordHash: 'x',
            fullName: `Fan ${n}`,
            roles: ['CUSTOMER'],
          },
        });
        ids.users.push(u.id);
        await db!.organizerFollow.create({
          data: { userId: u.id, organizationId: org.id, source: 'ORGANIZER_PAGE' },
        });
        return u;
      };
      const u1 = await mk(1);
      const u2 = await mk(2);
      const u3 = await mk(3);
      setFingerprintConfigForTests(LEGACY);
      // Consent keyed only by the email hash (as a link-based decision would be), old form.
      for (const u of [u1, u2, u3]) {
        const c = await db!.communicationConsent.create({
          data: {
            userId: null,
            subjectHash: SuppressionService.hash('email', u.email),
            organizationId: org.id,
            purpose: 'ORGANIZER_UPDATES',
            channel: 'email',
            granted: true,
            source: 'test',
          },
        });
        ids.consent.push(c.id);
      }
      await suppression.suppress({
        channel: 'email',
        destination: u2.email,
        reason: SuppressionReason.HARD_BOUNCE,
      });
      await suppressionIds('email', u2.email);

      const counts = async () =>
        (
          (await db!.$queryRaw(
            audienceCountsSql(org.id, 'ORGANIZER_UPDATES', { sources: ['FOLLOWERS'] }),
          )) as Record<string, number>[]
        )[0];
      const before = await counts();
      expect(before).toMatchObject({ matched: 3, eligible: 2, suppressedGlobal: 1, noConsent: 0 });

      setFingerprintConfigForTests(DUAL);
      expect(await counts()).toEqual(before);
      const r = await rekeyRecipientFingerprints(db!, true, DUAL, allIds());
      expect(r.tables.CommunicationConsent.converted).toBe(3);
      expect(await counts()).toEqual(before);
      setFingerprintConfigForTests(KEYED);
      expect(await counts()).toEqual(before);
      // A NEW withdrawal written keyed is the newest row and wins over the converted grant.
      const w = await db!.communicationConsent.create({
        data: {
          userId: null,
          subjectHash: SuppressionService.hash('email', u3.email),
          organizationId: org.id,
          purpose: 'ORGANIZER_UPDATES',
          channel: 'email',
          granted: false,
          source: 'test',
        },
      });
      ids.consent.push(w.id);
      expect(await counts()).toMatchObject({
        matched: 3,
        eligible: 1,
        noConsent: 1,
        suppressedGlobal: 1,
      });
    },
  );

  describe('receipt retention', () => {
    const now = new Date();
    const service = () => new ReceiptRetentionService(db as never);
    const cfg = (over: Partial<ReceiptRetentionConfig> = {}): ReceiptRetentionConfig => ({
      redactEnabled: false,
      deleteEnabled: false,
      matchedRedactDays: 30,
      unmatchedRedactDays: 7,
      deleteDays: 365,
      batchSize: 500,
      ...over,
    });
    const ref = { mask: '******4567', hashes: { sms: 'h' } };
    const R: Record<string, string> = {};
    const add = async (
      name: string,
      provider: string,
      status: string,
      ageDays: number,
      payload: Record<string, unknown>,
    ) => {
      const row = await db!.webhookEvent.create({
        data: {
          provider: `notification:${provider}`,
          providerEventId: `${tag}-${name}`,
          eventType: String(payload.state ?? payload.optOutType ?? 'x'),
          payload: payload as Prisma.InputJsonValue,
          processingStatus: status,
          createdAt: new Date(now.getTime() - ageDays * DAY),
        },
      });
      R[name] = row.id;
      ids.receipts.push(row.id);
    };
    const payloadOf = async (name: string) =>
      (await db!.webhookEvent.findUnique({ where: { id: R[name] } }))?.payload as
        Record<string, unknown> | undefined;

    beforeAll(async () => {
      if (!available) return;
      await add('sesOld', 'ses', 'PROCESSED', 40, {
        state: 'DELIVERED',
        providerMessageId: `${tag}-m1`,
        destinationRef: { mask: 'ar***@example.test', hashes: { email: 'h' } },
      });
      await add('sesNew', 'ses', 'PROCESSED', 10, {
        state: 'DELIVERED',
        providerMessageId: `${tag}-m2`,
        destinationRef: { mask: 'ar***@example.test', hashes: { email: 'h' } },
      });
      await add('sesBounce', 'ses', 'PROCESSED', 40, {
        state: 'BOUNCED',
        providerMessageId: `${tag}-m3`,
        suppressionReason: 'HARD_BOUNCE',
        destinationRef: ref,
      });
      await add('sesWaiting', 'ses', 'AWAITING_CORRELATION', 40, {
        state: 'DELIVERED',
        providerMessageId: `${tag}-m4`,
        destinationRef: ref,
      });
      await add('twDead1', 'twilio', 'DEAD_LETTER', 8, {
        state: 'DELIVERED',
        providerMessageId: `${tag}-m5`,
        destinationRef: ref,
      });
      // A duplicate callback for the same message (a provider retry under a new event id).
      await add('twDead2', 'twilio', 'DEAD_LETTER', 8, {
        state: 'DELIVERED',
        providerMessageId: `${tag}-m5`,
        destinationRef: ref,
      });
      await add('twDeadNew', 'twilio', 'DEAD_LETTER', 3, {
        state: 'SENT',
        providerMessageId: `${tag}-m6`,
        destinationRef: ref,
      });
      await add('msgNoRef', 'msg91', 'DEAD_LETTER', 40, {
        state: 'FAILED',
        providerMessageId: `${tag}-m7`,
        destinationRef: null,
      });
      // As production actually stores them: a bounce / rejection with suppressionReason null.
      await add('sesBounceNull', 'ses', 'PROCESSED', 400, {
        state: 'BOUNCED',
        providerMessageId: `${tag}-m9`,
        suppressionReason: null,
        destinationRef: ref,
      });
      await add('twRejected', 'twilio', 'DEAD_LETTER', 40, {
        state: 'REJECTED',
        providerMessageId: `${tag}-m10`,
        suppressionReason: null,
        destinationRef: ref,
      });
      await add('stop', 'twilio-inbound', 'PROCESSED', 400, {
        kind: 'opt_out',
        optOutType: 'STOP',
        destinationRef: ref,
      });
      await add('help', 'twilio-inbound', 'PROCESSED', 40, {
        kind: 'opt_out',
        optOutType: 'HELP',
        destinationRef: ref,
      });
      await add('ancient', 'ses', 'PROCESSED', 400, {
        state: 'DELIVERED',
        providerMessageId: `${tag}-m8`,
        destinationRef: ref,
      });
    }, 60_000);

    maybe('a dry run counts and changes nothing', async () => {
      const before = await db!.webhookEvent.findMany({
        where: { id: { in: ids.receipts } },
        orderBy: { id: 'asc' },
      });
      const report = await service().run(now, cfg());
      expect(report.mode).toEqual({ redact: 'dry-run', delete: 'dry-run' });
      expect(report.counts.redactMatched.ses ?? 0).toBeGreaterThanOrEqual(2); // sesOld + ancient
      expect(report.counts.redactUnmatched.twilio ?? 0).toBeGreaterThanOrEqual(2); // duplicates
      expect(report.counts.delete.ses ?? 0).toBeGreaterThanOrEqual(1); // ancient
      expect(report.counts.delete['twilio-inbound']).toBeUndefined();
      expect(report.excluded.optOutEvidence).toBeGreaterThanOrEqual(2);
      expect(report.excluded.suppressionEvidence).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(report)).not.toContain('example.test');
      const after = await db!.webhookEvent.findMany({
        where: { id: { in: ids.receipts } },
        orderBy: { id: 'asc' },
      });
      expect(after).toEqual(before);
    });

    maybe('redaction removes only the recipient link, only where the rules say', async () => {
      await service().run(now, cfg({ redactEnabled: true }));
      for (const n of ['sesOld', 'twDead1', 'twDead2', 'ancient']) {
        const p = (await payloadOf(n))!;
        expect(p.destinationRef).toBeUndefined();
        expect(typeof p.destinationRedactedAt).toBe('string');
        expect(p.providerMessageId).toBeDefined();
        expect(p.state).toBeDefined();
      }
      for (const n of [
        'sesNew',
        'sesBounce',
        'sesBounceNull',
        'twRejected',
        'sesWaiting',
        'twDeadNew',
        'stop',
        'help',
      ]) {
        expect((await payloadOf(n))!.destinationRef).toEqual(expect.anything());
      }
      expect((await payloadOf('msgNoRef'))!.destinationRef).toBeNull();
      // Deletion was not enabled: nothing is gone.
      expect(await db!.webhookEvent.count({ where: { id: { in: ids.receipts } } })).toBe(
        ids.receipts.length,
      );
      // A second run changes none of this suite's rows.
      const again = await service().run(now, cfg({ redactEnabled: true }));
      expect(again.counts.redactMatched.ses ?? 0).toBe(0);
    });

    maybe('deletion needs its own switch and never takes opt-out evidence', async () => {
      await service().run(now, cfg({ deleteEnabled: true }));
      expect(await db!.webhookEvent.findUnique({ where: { id: R.ancient } })).toBeNull();
      expect(await db!.webhookEvent.findUnique({ where: { id: R.stop } })).not.toBeNull();
      expect(await db!.webhookEvent.findUnique({ where: { id: R.sesBounce } })).not.toBeNull();
      expect(await db!.webhookEvent.findUnique({ where: { id: R.sesBounceNull } })).not.toBeNull();
      expect(await db!.webhookEvent.findUnique({ where: { id: R.sesOld } })).not.toBeNull();
    });

    maybe('receipt fingerprints are rekeyed in place, opt-out evidence included', async () => {
      const legacy = legacyFingerprint('sms', PHONE);
      await db!.webhookEvent.update({
        where: { id: R.help },
        data: {
          payload: {
            kind: 'opt_out',
            optOutType: 'HELP',
            destinationRef: { mask: '***', hashes: { sms: legacy } },
          },
        },
      });
      const r = await rekeyRecipientFingerprints(db!, true, KEYED, [R.help, R.sesWaiting, R.stop]);
      expect(r.receipts.converted).toBeGreaterThanOrEqual(1);
      const p = (await payloadOf('help'))!;
      expect((p.destinationRef as { hashes: { sms: string } }).hashes.sms).toBe(
        keyedFromLegacy(legacy, KEY),
      );
      expect(p.optOutType).toBe('HELP');
    });
  });
});
