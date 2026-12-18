import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SettlementService } from './settlement.service';
import { AutomaticPayoutService } from './automatic-payout.service';
import { RouteTransferService } from './route-transfer.service';
import { PayoutSettingsService } from '../../payouts/payout-settings.service';
import { providerClaimedSettlementWhere } from '../../payouts/payouts.service';
import { AUTOMATIC_PAYOUT_MAX_ATTEMPTS } from './automatic-payout-rules';
import { optInVerifiedAccounts } from './automatic-opt-in';

/**
 * integration-real-postgres - automatic organizer payouts end to end against a real database.
 *
 * The invariant: every unit of organizer revenue belongs to exactly ONE settlement path (manual
 * ledger or provider), and is paid at most once. Each test drives the real services; only the
 * provider adapters and the audit/notification sinks are stubbed. Nothing here is evidence of
 * provider behaviour - see docs/finance/AUTOMATED-PAYOUTS.md for what was verified live.
 *
 * Skips (never fabricates a pass) when no database is reachable.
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

const COUNTRY = 'Autopayland';
const DAY = 24 * 60 * 60 * 1000;
const admin = { id: 'autopay-test-admin', role: 'SUPER_ADMIN' } as never;
const staffAdmin = { id: 'autopay-test-staff', role: 'ADMIN' } as never;

describe('integration-real-postgres: automatic organizer payouts', () => {
  const url = loadDatabaseUrl();
  let db: Client | null = null;
  let available = false;
  const orgIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    if (!url) return;
    try {
      db = new PrismaClient({ datasources: { db: { url } } });
      await db.$queryRaw`SELECT 1`;
      // Hold release, Pay now and the switch read the Super Admin role from the database.
      await db.user.upsert({
        where: { id: 'autopay-test-admin' },
        create: {
          id: 'autopay-test-admin',
          email: 'autopay-test-admin@example.test',
          passwordHash: 'not-a-real-hash',
          fullName: 'Autopay Test',
          roles: ['SUPER_ADMIN'],
          status: 'ACTIVE',
        },
        update: { roles: ['SUPER_ADMIN'], status: 'ACTIVE' },
      });
      await db.user.upsert({
        where: { id: 'autopay-test-staff' },
        create: {
          id: 'autopay-test-staff',
          email: 'autopay-test-staff@example.test',
          passwordHash: 'not-a-real-hash',
          fullName: 'Autopay Test',
          roles: ['ADMIN'],
          status: 'ACTIVE',
        },
        update: { roles: ['ADMIN'], status: 'ACTIVE' },
      });
      available = true;
    } catch (err) {
      console.warn(`integration database unavailable: ${(err as Error).message.slice(-300)}`);
      available = false;
    }
  }, 60_000);

  afterAll(async () => {
    if (!available || !db) return;
    for (const orgId of orgIds) {
      const ss = await db.settlement.findMany({ where: { organizationId: orgId } });
      for (const s of ss) {
        await db.settlementReversalAttempt
          .deleteMany({ where: { settlementId: s.id } })
          .catch(() => {});
        await db.settlementTransferAttempt
          .deleteMany({ where: { settlementId: s.id } })
          .catch(() => {});
        await db.routeTransfer.deleteMany({ where: { settlementId: s.id } }).catch(() => {});
      }
      await db.payoutAllocation
        .deleteMany({ where: { payout: { organizationId: orgId } } })
        .catch(() => {});
      await db.payout.deleteMany({ where: { organizationId: orgId } }).catch(() => {});
      await db.payment
        .deleteMany({ where: { booking: { organizationId: orgId } } })
        .catch(() => {});
      await db.dispute.deleteMany({ where: { organizationId: orgId } }).catch(() => {});
      await db.settlement.deleteMany({ where: { organizationId: orgId } }).catch(() => {});
      await db.booking.deleteMany({ where: { organizationId: orgId } }).catch(() => {});
      await db.eventSession
        .deleteMany({ where: { event: { organizationId: orgId } } })
        .catch(() => {});
      await db.event.deleteMany({ where: { organizationId: orgId } }).catch(() => {});
      await db.venue.deleteMany({ where: { organizationId: orgId } }).catch(() => {});
      await db.organizerPaymentAccount
        .deleteMany({ where: { organizationId: orgId } })
        .catch(() => {});
      await db.payoutSetting.deleteMany({ where: { organizationId: orgId } }).catch(() => {});
      await db.organization.deleteMany({ where: { id: orgId } }).catch(() => {});
    }
    await db.$disconnect();
  }, 120_000);

  const maybe = (name: string, fn: () => Promise<void>, timeout = 90_000) =>
    it(
      name,
      async () => {
        if (!available) {
          console.warn(`SKIPPED (no database): ${name}`);
          return;
        }
        await fn();
      },
      timeout,
    );

  /** One organization per test (shared orgs make the payout guards interfere). */
  async function org(
    opts: { provider?: 'stripe' | 'razorpay'; optIn?: boolean; holdDays?: number } = {},
  ) {
    seq += 1;
    const stamp = `${Date.now()}-${seq}`;
    const o = await db!.organization.create({
      data: { name: `Autopay ${stamp}`, slug: `autopay-${stamp}`, status: 'APPROVED' },
    });
    orgIds.push(o.id);
    const provider = opts.provider ?? 'stripe';
    await db!.organizerPaymentAccount.create({
      data: {
        organizationId: o.id,
        provider,
        providerAccountId: provider === 'stripe' ? `acct_auto_${seq}` : `acc_auto_${seq}`,
        onboardingStatus: 'ENABLED',
        payoutsEnabled: true,
        chargesEnabled: true,
        detailsSubmitted: true,
        country: provider === 'stripe' ? 'US' : 'IN',
        defaultCurrency: provider === 'stripe' ? 'usd' : 'inr',
        automaticPayoutsAt: opts.optIn === false ? null : new Date(),
      },
    });
    await db!.payoutSetting.create({
      data: { organizationId: o.id, holdDays: opts.holdDays ?? 0 },
    });
    return o.id;
  }

  /** An event with one session that ended `endedDaysAgo` days ago. */
  async function event(orgId: string, opts: { endedDaysAgo?: number; status?: string } = {}) {
    seq += 1;
    const venue = await db!.venue.create({
      data: { organizationId: orgId, name: `AV${seq}`, city: 'Autotown', country: COUNTRY },
    });
    const ends = new Date(Date.now() - (opts.endedDaysAgo ?? 2) * DAY);
    const ev = await db!.event.create({
      data: {
        organizationId: orgId,
        venueId: venue.id,
        title: `Auto ${seq}`,
        slug: `auto-${Date.now()}-${seq}`,
        category: 'Music',
        status: (opts.status ?? 'PUBLISHED') as never,
      },
    });
    const session = await db!.eventSession.create({
      data: { eventId: ev.id, startsAt: new Date(ends.getTime() - 2 * 3600_000), endsAt: ends },
    });
    return { eventId: ev.id, sessionId: session.id };
  }

  async function pay(
    orgId: string,
    ev: { eventId: string; sessionId: string },
    netMinor: number,
    provider: 'stripe' | 'razorpay' = 'stripe',
  ) {
    seq += 1;
    const currency = provider === 'stripe' ? 'usd' : 'inr';
    const booking = await db!.booking.create({
      data: {
        organizationId: orgId,
        eventId: ev.eventId,
        eventSessionId: ev.sessionId,
        buyerName: 'Buyer',
        buyerEmail: `buyer${seq}@autopay.test`,
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        holdExpiresAt: new Date(),
        subtotalMinor: netMinor,
        totalMinor: netMinor + 100,
        currency: currency.toUpperCase(),
      } as never,
    });
    return db!.payment.create({
      data: {
        bookingId: booking.id,
        provider,
        status: 'SUCCEEDED',
        amountMinor: netMinor + 100,
        currency: currency.toUpperCase(),
        providerRef: provider === 'stripe' ? `pi_auto_${seq}` : `pay_auto_${seq}`,
        organizerNetMinor: netMinor,
        platformFeeMinor: 100,
        paidAt: new Date(),
      },
    });
  }

  function build(
    opts: {
      createTransfer?: jest.Mock;
      reverseTransfer?: jest.Mock;
      reader?: { getTransferState: jest.Mock };
      route?: Record<string, jest.Mock>;
      routeEnabled?: boolean;
    } = {},
  ) {
    const notify = jest.fn().mockResolvedValue(undefined);
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const createTransfer =
      opts.createTransfer ??
      jest.fn(async () => ({
        kind: 'ACCEPTED',
        transferId: `tr_auto_${Date.now()}_${Math.random()}`,
        raw: {},
        confirmed: true,
      }));
    const reverseTransfer =
      opts.reverseTransfer ??
      jest.fn(async (input: { amountMinor: number }) => ({
        kind: 'CONFIRMED',
        reversalId: `trr_${Date.now()}_${Math.random()}`,
        confirmedMinor: input.amountMinor,
        raw: {},
      }));
    const stripe = {
      name: 'stripe',
      createTransfer,
      reverseTransfer,
      capabilities: { supportsIdempotentTransfer: true, supportsTransferStatusQuery: true },
    };
    const razorpay = {
      name: 'razorpay',
      capabilities: { supportsIdempotentTransfer: false, supportsTransferStatusQuery: false },
      reverseTransfer:
        opts.route?.reverseTransfer ??
        jest.fn(async () => ({ kind: 'ACCEPTED', reversalId: `rvrsl_${Date.now()}`, raw: {} })),
      createTransfer:
        opts.route?.createTransfer ??
        jest.fn(async () => ({
          kind: 'ACCEPTED',
          transferId: `trf_topup_${Date.now()}_${Math.random()}`,
          raw: {},
        })),
      createHeldPaymentTransfer:
        opts.route?.createHeldPaymentTransfer ??
        jest.fn(async () => ({
          kind: 'ACCEPTED',
          transferId: `trf_${Date.now()}_${Math.random()}`,
          raw: {},
        })),
      setRouteTransferHold:
        opts.route?.setRouteTransferHold ?? jest.fn(async () => ({ kind: 'CONFIRMED', raw: {} })),
      getRouteTransfer:
        opts.route?.getRouteTransfer ??
        jest.fn(async () => ({
          status: 'processed',
          settlementStatus: 'settled',
          onHold: false,
          amountMinor: null,
          amountReversedMinor: null,
        })),
    };
    const resolver = { get: jest.fn((name: string) => (name === 'razorpay' ? razorpay : stripe)) };
    const flags: Record<string, unknown> = {
      PAYOUT_EXECUTION_ENABLED: 'true',
      AUTOMATIC_PAYOUTS_ENABLED: 'true',
      RAZORPAY_ROUTE_ENABLED: opts.routeEnabled ?? true,
    };
    const config = { get: jest.fn((k: string) => flags[k]) };
    const notifications = { send: notify, sendCritical: notify, fanOutCritical: notify };
    const route = new RouteTransferService(
      db as never,
      audit as never,
      notifications as never,
      resolver as never,
    );
    const settlements = new SettlementService(
      db as never,
      audit as never,
      notifications as never,
      config as never,
      resolver as never,
      route,
    );
    const settings = new PayoutSettingsService(db as never, audit as never, config as never);
    const reader = opts.reader ?? {
      getTransferState: jest.fn(async () => ({
        transferId: null,
        disposition: 'UNKNOWN',
        amountMinor: null,
        currency: null,
        providerStatusRaw: null,
      })),
    };
    const job = new AutomaticPayoutService(
      db as never,
      audit as never,
      settings,
      settlements,
      { for: () => reader } as never,
      route,
    );
    return { settlements, job, route, createTransfer, reverseTransfer, razorpay, notify, audit };
  }

  async function complete(eventId: string) {
    await db!.event.update({ where: { id: eventId }, data: { status: 'COMPLETED' } });
  }
  const settlementOf = (eventId: string) => db!.settlement.findFirstOrThrow({ where: { eventId } });

  // ── ownership ──────────────────────────────────────────────────────────────────────────

  maybe(
    'a settlement is AUTOMATIC only when the organizer opted in before its first sale',
    async () => {
      const { settlements } = build();
      const manualOrg = await org({ optIn: false });
      const ev1 = await event(manualOrg);
      await pay(manualOrg, ev1, 5_000);
      await settlements.syncForEvent(ev1.eventId);
      expect((await settlementOf(ev1.eventId)).payoutMode).toBe('MANUAL');

      // Opting in later never moves the existing event: more sales, still MANUAL.
      await db!.organizerPaymentAccount.updateMany({
        where: { organizationId: manualOrg },
        data: { automaticPayoutsAt: new Date() },
      });
      await pay(manualOrg, ev1, 5_000);
      await settlements.syncForEvent(ev1.eventId);
      expect((await settlementOf(ev1.eventId)).payoutMode).toBe('MANUAL');

      // A new event after the opt-in is automatic.
      const ev2 = await event(manualOrg);
      await pay(manualOrg, ev2, 5_000);
      await settlements.syncForEvent(ev2.eventId);
      expect((await settlementOf(ev2.eventId)).payoutMode).toBe('AUTOMATIC');
    },
  );

  maybe('an AUTOMATIC event is claimed away from the manual ledger from creation', async () => {
    const { settlements } = build();
    const o = await org();
    const ev = await event(o);
    await pay(o, ev, 7_000);
    await settlements.syncForEvent(ev.eventId);
    const s = await settlementOf(ev.eventId);
    expect(s.status).toBe('HELD');
    const claimed = await db!.settlement.findMany({
      where: { organizationId: o, ...providerClaimedSettlementWhere() },
      select: { eventId: true },
    });
    expect(claimed.map((c: { eventId: string }) => c.eventId)).toEqual([ev.eventId]);
  });

  // ── hold -> release ────────────────────────────────────────────────────────────────────

  maybe(
    'pays once after the event finished and the hold passed; a second run pays nothing',
    async () => {
      const { settlements, job, createTransfer } = build();
      const o = await org({ holdDays: 1 });
      const ev = await event(o, { endedDaysAgo: 2 });
      await pay(o, ev, 10_000);
      await pay(o, ev, 5_000);
      await settlements.syncForEvent(ev.eventId);

      // Not completed yet: nothing happens.
      await job.run();
      expect(createTransfer).not.toHaveBeenCalled();

      await complete(ev.eventId);
      const first = await job.run();
      expect(first.released).toBe(1);
      const again = await job.run();
      expect(again.released).toBe(0);
      expect(createTransfer).toHaveBeenCalledTimes(1);
      expect(createTransfer.mock.calls[0][0].amountMinor).toBe(15_000);

      const s = await settlementOf(ev.eventId);
      expect(s.status).toBe('TRANSFERRED');
      expect(s.transferredMinor).toBe(15_000);
      expect(s.releasedMinor).toBe(15_000);
      expect(s.transferConfirmedAt).not.toBeNull();
    },
  );

  maybe('waits while the holding period runs', async () => {
    const { settlements, job, createTransfer } = build();
    const o = await org({ holdDays: 7 });
    const ev = await event(o, { endedDaysAgo: 2 });
    await pay(o, ev, 10_000);
    await settlements.syncForEvent(ev.eventId);
    await complete(ev.eventId);
    const run = await job.run();
    expect(run.waiting).toBeGreaterThanOrEqual(1);
    expect(createTransfer).not.toHaveBeenCalled();
    // The event's own override (0 days) lets it go: the existing early-release rule.
    await db!.event.update({ where: { id: ev.eventId }, data: { payoutHoldDays: 0 } });
    await job.run();
    expect(createTransfer).toHaveBeenCalledTimes(1);
  });

  maybe(
    'a cancelled event is never paid out, and refunds simply reduce what was held',
    async () => {
      const { settlements, job, createTransfer } = build();
      const o = await org();
      const ev = await event(o, { endedDaysAgo: 2 });
      await pay(o, ev, 10_000);
      await settlements.syncForEvent(ev.eventId);
      await db!.event.update({
        where: { id: ev.eventId },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });
      await settlements.applyRefund(ev.eventId, 'usd', 10_000);
      await job.run();
      expect(createTransfer).not.toHaveBeenCalled();
      const s = await settlementOf(ev.eventId);
      expect(s.transferredMinor).toBe(0);
      expect(s.refundsMinor).toBe(10_000);
    },
  );

  maybe('an open dispute holds the payout until it closes', async () => {
    const { settlements, job, createTransfer } = build();
    const o = await org();
    const ev = await event(o);
    const p = await pay(o, ev, 10_000);
    await settlements.syncForEvent(ev.eventId);
    await complete(ev.eventId);
    const d = await db!.dispute.create({
      data: {
        providerDisputeId: `dp_auto_${seq}`,
        paymentId: p.id,
        organizationId: o,
        eventId: ev.eventId,
        amountMinor: 2_000,
        status: 'NEEDS_RESPONSE',
      },
    });
    await settlements.applyDispute(ev.eventId, 'usd', {
      amountMinor: 2_000,
      open: true,
      lost: false,
    });
    await job.run();
    expect(createTransfer).not.toHaveBeenCalled();
    expect((await settlementOf(ev.eventId)).status).toBe('BLOCKED');

    // Lost: deducted once, hold lifted by the job, the rest paid.
    await db!.dispute.update({ where: { id: d.id }, data: { status: 'LOST' } });
    await settlements.applyDispute(ev.eventId, 'usd', {
      amountMinor: 2_000,
      open: false,
      lost: true,
    });
    const run = await job.run();
    expect(run.holdsLifted).toBe(1);
    await job.run();
    expect(createTransfer).toHaveBeenCalledTimes(1);
    expect(createTransfer.mock.calls[0][0].amountMinor).toBe(8_000);
  });

  // ── existing manual records are never paid again ───────────────────────────────────────

  maybe('a manual payout covering the event stops the automatic transfer', async () => {
    const { settlements, job, createTransfer } = build();
    const o = await org();
    const ev = await event(o);
    await pay(o, ev, 10_000);
    await settlements.syncForEvent(ev.eventId);
    await complete(ev.eventId);
    // A payout recorded by hand for this event, in the ledger's UPPER-case currency.
    await db!.payout.create({
      data: {
        organizationId: o,
        eventId: ev.eventId,
        currency: 'USD',
        status: 'PAID',
        grossMinor: 10_000,
        netMinor: 10_000,
        periodStart: new Date(Date.now() - 30 * DAY),
        periodEnd: new Date(),
      } as never,
    });
    await job.run();
    expect(createTransfer).not.toHaveBeenCalled();
  });

  maybe(
    'the manual-ledger gate now matches payouts whatever the currency case (staff release)',
    async () => {
      const { settlements, createTransfer } = build();
      const o = await org({ optIn: false });
      const ev = await event(o);
      await pay(o, ev, 10_000);
      await settlements.syncForEvent(ev.eventId);
      const s = await settlementOf(ev.eventId);
      await db!.settlement.update({
        where: { id: s.id },
        data: { status: 'APPROVED', approvedByUserId: 'someone-else' },
      });
      await db!.payout.create({
        data: {
          organizationId: o,
          eventId: null,
          currency: 'USD',
          status: 'PENDING',
          grossMinor: 10_000,
          netMinor: 10_000,
          periodStart: new Date(Date.now() - 30 * DAY),
          periodEnd: new Date(),
        } as never,
      });
      await expect(
        settlements.release({ id: 'releaser-x', role: 'ADMIN' } as never, s.id),
      ).rejects.toThrow(/payout already covers/i);
      expect(createTransfer).not.toHaveBeenCalled();
    },
  );

  // ── failures, retries, recovery ────────────────────────────────────────────────────────

  maybe(
    'a refused transfer retries with backoff and alerts the operator only when retries run out',
    async () => {
      const refused = jest.fn(async () => ({
        kind: 'REFUSED',
        code: 'insufficient_funds',
        message: 'Insufficient funds in the platform balance',
        retryable: true,
        raw: {},
      }));
      const { settlements, job, notify } = build({ createTransfer: refused });
      const o = await org();
      const ev = await event(o);
      await pay(o, ev, 10_000);
      await settlements.syncForEvent(ev.eventId);
      await complete(ev.eventId);

      for (let i = 1; i <= AUTOMATIC_PAYOUT_MAX_ATTEMPTS; i += 1) {
        await job.run();
        const s = await settlementOf(ev.eventId);
        expect(s.status).toBe('FAILED');
        expect(s.autoAttempts).toBe(i);
        if (i < AUTOMATIC_PAYOUT_MAX_ATTEMPTS) {
          expect(s.nextAutoAttemptAt).not.toBeNull();
          expect(notify).not.toHaveBeenCalled();
          // Time passes: make the retry due now.
          await db!.settlement.update({
            where: { id: s.id },
            data: { nextAutoAttemptAt: new Date(0) },
          });
        } else {
          expect(s.nextAutoAttemptAt).toBeNull();
          expect(s.autoAlertedAt).not.toBeNull();
        }
      }
      expect(refused).toHaveBeenCalledTimes(AUTOMATIC_PAYOUT_MAX_ATTEMPTS);
      // Each retry asks under a NEW key: Stripe replays a stored refusal for a reused key.
      const keys = (refused.mock.calls as unknown as [{ idempotencyKey: string }][]).map(
        ([req]) => req.idempotencyKey,
      );
      expect(new Set(keys).size).toBe(AUTOMATIC_PAYOUT_MAX_ATTEMPTS);
      // Out of retries: further runs do nothing until a person acts.
      await job.run();
      expect(refused).toHaveBeenCalledTimes(AUTOMATIC_PAYOUT_MAX_ATTEMPTS);
      expect((await settlementOf(ev.eventId)).transferredMinor).toBe(0);
    },
  );

  maybe('a retry after a refusal succeeds and pays exactly once', async () => {
    let calls = 0;
    const flaky = jest.fn(async (req: { amountMinor: number }) => {
      calls += 1;
      if (calls === 1) {
        return {
          kind: 'REFUSED',
          code: 'balance_insufficient',
          message: 'Insufficient funds',
          retryable: true,
          raw: {},
        };
      }
      return {
        kind: 'ACCEPTED',
        transferId: 'tr_retry_ok',
        confirmed: true,
        raw: { amount: req.amountMinor },
      };
    });
    const { settlements, job } = build({ createTransfer: flaky });
    const o = await org();
    const ev = await event(o);
    await pay(o, ev, 10_000);
    await settlements.syncForEvent(ev.eventId);
    await complete(ev.eventId);
    await job.run();
    const failed = await settlementOf(ev.eventId);
    expect(failed.status).toBe('FAILED');
    await db!.settlement.update({
      where: { id: failed.id },
      data: { nextAutoAttemptAt: new Date(0) },
    });
    await job.run();
    await job.run();
    const paid = await settlementOf(ev.eventId);
    expect(paid.status).toBe('TRANSFERRED');
    expect(paid.transferConfirmedAt).not.toBeNull();
    expect(flaky).toHaveBeenCalledTimes(2);
    const [first, second] = (flaky.mock.calls as unknown as [{ idempotencyKey: string }][]).map(
      ([r]) => r.idempotencyKey,
    );
    expect(second).not.toBe(first);
  });

  maybe(
    'an unknown outcome is never resent; reconciliation applies it once when the provider shows it sent',
    async () => {
      const timeout = jest.fn(async () => ({ kind: 'INDETERMINATE', raw: { message: 'timeout' } }));
      let sentId = '';
      const reader = {
        getTransferState: jest.fn(async (lookup: { amountMinor: number }) => ({
          transferId: sentId,
          disposition: 'SENT',
          amountMinor: lookup.amountMinor,
          currency: 'usd',
          providerStatusRaw: 'balance_transaction',
        })),
      };
      const { settlements, job } = build({ createTransfer: timeout, reader });
      const o = await org();
      const ev = await event(o);
      await pay(o, ev, 12_000);
      await settlements.syncForEvent(ev.eventId);
      await complete(ev.eventId);

      await job.run();
      let s = await settlementOf(ev.eventId);
      expect(s.status).toBe('FAILED');
      expect(s.nextAutoAttemptAt).toBeNull(); // never retried by itself
      sentId = `tr_found_${seq}`;
      // Past the recovery grace period.
      await db!.settlementTransferAttempt.updateMany({
        where: { settlementId: s.id },
        data: { requestedAt: new Date(Date.now() - 3600_000) },
      });
      const run = await job.run();
      expect(run.recovered).toBe(1);
      await job.run();
      s = await settlementOf(ev.eventId);
      expect(timeout).toHaveBeenCalledTimes(1);
      expect(s.status).toBe('TRANSFERRED');
      expect(s.transferredMinor).toBe(12_000);
      expect(s.releasedMinor).toBe(12_000);
      expect(s.providerTransferId).toBe(sentId);
    },
  );

  maybe(
    'a transfer accepted without proof is confirmed later by reading the provider',
    async () => {
      const unconfirmed = jest.fn(async () => ({
        kind: 'ACCEPTED',
        transferId: `tr_pending_${seq}`,
        raw: {},
      }));
      const reader = {
        getTransferState: jest.fn(async () => ({
          transferId: `tr_pending_${seq}`,
          disposition: 'SENT',
          amountMinor: 9_000,
          currency: 'usd',
          providerStatusRaw: 'balance_transaction',
        })),
      };
      const { settlements, job } = build({ createTransfer: unconfirmed, reader });
      const o = await org();
      const ev = await event(o);
      await pay(o, ev, 9_000);
      await settlements.syncForEvent(ev.eventId);
      await complete(ev.eventId);
      const run = await job.run();
      expect(run.released).toBe(1);
      expect(run.confirmed).toBe(1);
      expect((await settlementOf(ev.eventId)).transferConfirmedAt).not.toBeNull();
    },
  );

  // ── refunds after the transfer ─────────────────────────────────────────────────────────

  maybe(
    'partial, second partial and full refunds after transfer claw back exactly what was sent',
    async () => {
      const { settlements, job, reverseTransfer } = build();
      const o = await org();
      const ev = await event(o);
      await pay(o, ev, 10_000);
      await settlements.syncForEvent(ev.eventId);
      await complete(ev.eventId);
      await job.run();

      await settlements.applyRefund(ev.eventId, 'usd', 2_000);
      await settlements.applyRefund(ev.eventId, 'usd', 3_000);
      await settlements.applyRefund(ev.eventId, 'usd', 5_000);
      // Nothing left: a further refund cannot claw back more than was sent.
      await settlements.applyRefund(ev.eventId, 'usd', 1_000);

      const s = await settlementOf(ev.eventId);
      const attempts = await db!.settlementReversalAttempt.findMany({
        where: { settlementId: s.id },
      });
      const confirmed = attempts.reduce(
        (t: number, a: { confirmedMinor: number }) => t + a.confirmedMinor,
        0,
      );
      expect(reverseTransfer).toHaveBeenCalledTimes(3);
      expect(confirmed).toBe(10_000);
      expect(s.transferredMinor).toBe(0);
      expect(s.transferredMinor).toBe(s.releasedMinor - confirmed);
      // Still claimed by the provider path: the manual ledger can never pay it again.
      const claimed = await db!.settlement.count({
        where: { id: s.id, ...providerClaimedSettlementWhere() },
      });
      expect(claimed).toBe(1);
    },
  );

  // ── operator actions ───────────────────────────────────────────────────────────────────

  maybe('a hold stops the job; releasing the hold lets it pay', async () => {
    const { settlements, job, createTransfer } = build();
    const o = await org();
    const ev = await event(o);
    await pay(o, ev, 10_000);
    await settlements.syncForEvent(ev.eventId);
    await complete(ev.eventId);
    const s = await settlementOf(ev.eventId);
    await settlements.block(admin, s.id, 'Checking a complaint');
    await job.run();
    expect(createTransfer).not.toHaveBeenCalled();
    await settlements.releaseHold(admin, s.id);
    await job.run();
    expect(createTransfer).toHaveBeenCalledTimes(1);
  });

  // ── India: Razorpay Route held transfers ───────────────────────────────────────────────

  maybe(
    'Route: held at capture, refund reversed out of the hold, released once for the net',
    async () => {
      const { settlements, job, razorpay } = build();
      const o = await org({ provider: 'razorpay' });
      const ev = await event(o);
      const p1 = await pay(o, ev, 50_000, 'razorpay');
      const p2 = await pay(o, ev, 30_000, 'razorpay');
      await settlements.onPaymentSucceeded(ev.eventId);
      const s0 = await settlementOf(ev.eventId);
      expect(s0.payoutMode).toBe('AUTOMATIC');
      let rows = await db!.routeTransfer.findMany({ where: { settlementId: s0.id } });
      expect(rows.map((r: { status: string }) => r.status)).toEqual(['HELD', 'HELD']);
      expect(razorpay.createHeldPaymentTransfer).toHaveBeenCalledTimes(2);

      // Capturing again (a webhook replay) creates nothing new.
      await settlements.onPaymentSucceeded(ev.eventId);
      expect(razorpay.createHeldPaymentTransfer).toHaveBeenCalledTimes(2);

      // Refund 10,000 of p1's share before the event: reversed out of p1's held transfer.
      const recorded = await settlements.recordRefund(db as never, ev.eventId, 'inr', 10_000);
      await settlements.reverseRecordedRefund(recorded, { paymentId: p1.id, causeId: 'rfnd_1' });
      const p1Row = rows.find((r: { paymentId: string }) => r.paymentId === p1.id)!;
      // Release must wait for Razorpay to confirm the reversal.
      await complete(ev.eventId);
      await job.run();
      expect(razorpay.setRouteTransferHold).not.toHaveBeenCalled();
      // The transfer.reversed webhook confirms it.
      expect(await settlements.applyRouteReversalEvidence(p1Row.providerTransferId!, 10_000)).toBe(
        true,
      );
      // Replayed webhook: no double count.
      expect(await settlements.applyRouteReversalEvidence(p1Row.providerTransferId!, 10_000)).toBe(
        true,
      );
      // The failed release scheduled a retry; make it due.
      await db!.settlement.update({
        where: { id: s0.id },
        data: { nextAutoAttemptAt: new Date(0) },
      });

      await job.run();
      expect(razorpay.setRouteTransferHold).toHaveBeenCalledTimes(2);
      const s = await settlementOf(ev.eventId);
      expect(s.status).toBe('TRANSFERRED');
      expect(s.releasedMinor).toBe(80_000);
      expect(s.transferredMinor).toBe(70_000);
      expect(s.transferConfirmedAt).not.toBeNull();
      rows = await db!.routeTransfer.findMany({ where: { settlementId: s0.id } });
      // Released, and the same run's reconciliation already read Razorpay's 'settled'.
      expect(rows.map((r: { status: string }) => r.status)).toEqual(['SETTLED', 'SETTLED']);
      void p2;

      // A refund after release reverses out of the released transfer and lowers what is held out.
      const r2 = await settlements.recordRefund(db as never, ev.eventId, 'inr', 5_000);
      await settlements.reverseRecordedRefund(r2, { paymentId: p2.id, causeId: 'rfnd_2' });
      const p2Row = rows.find((r: { paymentId: string }) => r.paymentId === p2.id)!;
      await settlements.applyRouteReversalEvidence(p2Row.providerTransferId!, 5_000);
      const after = await settlementOf(ev.eventId);
      expect(after.transferredMinor).toBe(65_000);
    },
  );

  maybe('Route: a cancelled event releases nothing; buyer refunds reverse the holds', async () => {
    const { settlements, job, razorpay } = build();
    const o = await org({ provider: 'razorpay' });
    const ev = await event(o);
    const p = await pay(o, ev, 40_000, 'razorpay');
    await settlements.onPaymentSucceeded(ev.eventId);
    await db!.event.update({
      where: { id: ev.eventId },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });
    const recorded = await settlements.recordRefund(db as never, ev.eventId, 'inr', 40_000);
    await settlements.reverseRecordedRefund(recorded, { paymentId: p.id, causeId: 'rfnd_c' });
    expect(razorpay.reverseTransfer).toHaveBeenCalledWith(
      expect.objectContaining({ amountMinor: 40_000 }),
    );
    await job.run();
    expect(razorpay.setRouteTransferHold).not.toHaveBeenCalled();
    expect((await settlementOf(ev.eventId)).transferredMinor).toBe(0);
  });

  // ── review fixes ───────────────────────────────────────────────────────────────────────

  maybe(
    'a staff replay after refused + unknown attempts reuses the unknown attempt key, never a new one',
    async () => {
      const results = [
        {
          kind: 'REFUSED',
          code: 'balance_insufficient',
          message: 'no funds',
          retryable: true,
          raw: {},
        },
        { kind: 'INDETERMINATE', raw: { message: 'timeout' } },
        { kind: 'ACCEPTED', transferId: 'tr_replayed', raw: {}, confirmed: true },
      ];
      const createTransfer = jest.fn(async () => results.shift());
      const { settlements, job } = build({ createTransfer });
      const o = await org();
      const ev = await event(o);
      await pay(o, ev, 10_000);
      await settlements.syncForEvent(ev.eventId);
      await complete(ev.eventId);
      await job.run(); // refused under the base key
      const s1 = await settlementOf(ev.eventId);
      await db!.settlement.update({
        where: { id: s1.id },
        data: { nextAutoAttemptAt: new Date(0) },
      });
      await job.run(); // unknown under base_retry1
      const unknown = await db!.settlementTransferAttempt.findFirst({
        where: { settlementId: s1.id, status: 'UNKNOWN' },
      });
      expect(unknown!.idempotencyKey).toMatch(/_retry1$/);

      await settlements.payNow(admin, s1.id);
      const keys = (createTransfer.mock.calls as unknown as [{ idempotencyKey: string }][]).map(
        ([r]) => r.idempotencyKey,
      );
      expect(keys[2]).toBe(unknown!.idempotencyKey);
      const after = await db!.settlementTransferAttempt.findUnique({ where: { id: unknown!.id } });
      expect(after!.status).toBe('SUCCEEDED');
      expect((await settlementOf(ev.eventId)).transferredMinor).toBe(10_000);
    },
  );

  maybe('an unknown attempt too old for the provider to match blocks a replay', async () => {
    const createTransfer = jest
      .fn()
      .mockResolvedValueOnce({ kind: 'INDETERMINATE', raw: { message: 'timeout' } });
    const { settlements, job } = build({ createTransfer });
    const o = await org();
    const ev = await event(o);
    await pay(o, ev, 10_000);
    await settlements.syncForEvent(ev.eventId);
    await complete(ev.eventId);
    await job.run();
    const s = await settlementOf(ev.eventId);
    await db!.settlementTransferAttempt.updateMany({
      where: { settlementId: s.id },
      data: { requestedAt: new Date(Date.now() - 2 * 86_400_000) },
    });
    await settlements.payNow(admin, s.id).catch(() => undefined);
    expect(createTransfer).toHaveBeenCalledTimes(1);
    expect((await settlementOf(ev.eventId)).status).toBe('BLOCKED');
  });

  maybe('an open dispute stops hold release and Pay now', async () => {
    const { settlements, createTransfer } = build();
    const o = await org();
    const ev = await event(o);
    const p = await pay(o, ev, 10_000);
    await settlements.syncForEvent(ev.eventId);
    await complete(ev.eventId);
    await db!.dispute.create({
      data: {
        providerDisputeId: `du_review_${Date.now()}`,
        provider: 'stripe',
        organizationId: o.id,
        eventId: ev.eventId,
        paymentId: p.id,
        amountMinor: 10_000,
        currency: 'usd',
        status: 'NEEDS_RESPONSE',
      } as never,
    });
    await settlements.applyDispute(ev.eventId, 'usd', {
      amountMinor: 10_000,
      open: true,
      lost: false,
    });
    const s = await settlementOf(ev.eventId);
    expect(s.status).toBe('BLOCKED');
    await expect(settlements.releaseHold(admin, s.id)).rejects.toThrow(/dispute/);
    await db!.settlement.update({ where: { id: s.id }, data: { status: 'ELIGIBLE' } });
    await expect(settlements.payNow(admin, s.id)).rejects.toThrow(/dispute/);
    expect(createTransfer).not.toHaveBeenCalled();
  });

  maybe('hold release, Pay now and the switch need an active Super Admin', async () => {
    const { settlements, createTransfer } = build();
    const o = await org();
    const ev = await event(o);
    await pay(o, ev, 10_000);
    await settlements.syncForEvent(ev.eventId);
    await complete(ev.eventId);
    const s = await settlementOf(ev.eventId);
    await settlements.block(admin, s.id, 'Checking');
    await expect(settlements.releaseHold(staffAdmin, s.id)).rejects.toThrow(/Super Admin/);
    await expect(settlements.payNow(staffAdmin, s.id)).rejects.toThrow(/Super Admin/);
    await expect(
      settlements.setAutomaticPayouts(staffAdmin, o.id, 'stripe', false),
    ).rejects.toThrow(/Super Admin/);
    expect(createTransfer).not.toHaveBeenCalled();
  });

  maybe(
    'Route: a refund before the hold exists is netted; a fully refunded payment is never held',
    async () => {
      const { settlements, job, razorpay } = build();
      const o = await org({ provider: 'razorpay' });
      const ev = await event(o);
      const p1 = await pay(o, ev, 50_000, 'razorpay');
      const p2 = await pay(o, ev, 30_000, 'razorpay');
      await settlements.syncForEvent(ev.eventId);
      // Refunds land before any transfer exists.
      const r1 = await settlements.recordRefund(db as never, ev.eventId, 'inr', 20_000);
      await settlements.reverseRecordedRefund(r1, { paymentId: p1.id, causeId: 'rf_early_1' });
      const r2 = await settlements.recordRefund(db as never, ev.eventId, 'inr', 30_000);
      await settlements.reverseRecordedRefund(r2, { paymentId: p2.id, causeId: 'rf_early_2' });
      expect(razorpay.reverseTransfer).not.toHaveBeenCalled();

      await settlements.onPaymentSucceeded(ev.eventId);
      expect(razorpay.createHeldPaymentTransfer).toHaveBeenCalledTimes(1);
      expect(razorpay.createHeldPaymentTransfer).toHaveBeenCalledWith(
        expect.objectContaining({ amountMinor: 30_000 }),
      );
      await complete(ev.eventId);
      await job.run();
      const s = await settlementOf(ev.eventId);
      expect(s.status).toBe('TRANSFERRED');
      expect(s.transferredMinor).toBe(30_000);
    },
  );

  maybe('Route: a refund while the transfer is unconfirmed blocks release and alerts', async () => {
    const { settlements, job, razorpay, audit } = build({
      route: {
        createHeldPaymentTransfer: jest.fn(async () => ({
          kind: 'INDETERMINATE',
          raw: { message: 'timeout' },
        })),
      },
    });
    const o = await org({ provider: 'razorpay' });
    const ev = await event(o);
    const p = await pay(o, ev, 50_000, 'razorpay');
    await settlements.onPaymentSucceeded(ev.eventId);
    const r = await settlements.recordRefund(db as never, ev.eventId, 'inr', 10_000);
    await settlements.reverseRecordedRefund(r, { paymentId: p.id, causeId: 'rf_unknown' });
    const row = await db!.routeTransfer.findUnique({ where: { paymentId: p.id } });
    expect(row!.unappliedRefundMinor).toBe(10_000);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ROUTE_TRANSFER_ATTENTION' }),
    );
    await complete(ev.eventId);
    await job.run();
    expect(razorpay.setRouteTransferHold).not.toHaveBeenCalled();
  });

  maybe('Route: a lost dispute is reversed out of the payment transfer', async () => {
    const { settlements, razorpay } = build();
    const o = await org({ provider: 'razorpay' });
    const ev = await event(o);
    const p = await pay(o, ev, 50_000, 'razorpay');
    await settlements.onPaymentSucceeded(ev.eventId);
    await settlements.applyDispute(ev.eventId, 'inr', {
      amountMinor: 50_000,
      open: false,
      lost: true,
      paymentId: p.id,
      disputeId: 'disp_route_1',
    });
    expect(razorpay.reverseTransfer).toHaveBeenCalledWith(
      expect.objectContaining({ amountMinor: 50_000 }),
    );
  });

  maybe('Route: released is not paid until Razorpay reports every transfer settled', async () => {
    let settledNow = false;
    const getRouteTransfer = jest.fn(async () => ({
      status: 'processed',
      settlementStatus: settledNow ? 'settled' : 'pending',
      onHold: false,
      amountMinor: null,
      amountReversedMinor: null,
    }));
    const { settlements, job } = build({ route: { getRouteTransfer } });
    const o = await org({ provider: 'razorpay' });
    const ev = await event(o);
    await pay(o, ev, 50_000, 'razorpay');
    await settlements.onPaymentSucceeded(ev.eventId);
    await complete(ev.eventId);
    await job.run();
    let s = await settlementOf(ev.eventId);
    expect(s.status).toBe('TRANSFERRED');
    expect(s.transferConfirmedAt).toBeNull();
    settledNow = true;
    await job.run();
    s = await settlementOf(ev.eventId);
    expect(s.transferConfirmedAt).not.toBeNull();
  });

  // ── Route edge cases (follow-up review) ────────────────────────────────────────────────

  maybe(
    'Route: a refund that read NOT_HELD just before the hold landed is reversed, not lost',
    async () => {
      const { settlements, route, razorpay } = build();
      const o = await org({ provider: 'razorpay' });
      const ev = await event(o);
      const p = await pay(o, ev, 50_000, 'razorpay');
      await settlements.syncForEvent(ev.eventId);
      const r1 = await settlements.recordRefund(db as never, ev.eventId, 'inr', 10_000);
      await settlements.reverseRecordedRefund(r1, { paymentId: p.id, causeId: 'rf_race_1' });
      const stale = await db!.routeTransfer.findUnique({ where: { paymentId: p.id } });
      expect(stale!.status).toBe('NOT_HELD');
      await settlements.onPaymentSucceeded(ev.eventId); // the hold completes: HELD, 40,000
      expect((await db!.routeTransfer.findUnique({ where: { paymentId: p.id } }))!.status).toBe(
        'HELD',
      );

      // The next refund's first read is the stale NOT_HELD row, as if it raced the hold.
      let staleOnce: unknown = { ...stale, settlement: null };
      const rt = db!.routeTransfer;
      const racingRt = new Proxy(rt, {
        get(target, key) {
          if (key === 'findUnique' && staleOnce) {
            return async () => {
              const s = staleOnce;
              staleOnce = null;
              return s;
            };
          }
          const v = (target as unknown as Record<string | symbol, unknown>)[key];
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      const racingDb = new Proxy(db!, {
        get(target, key) {
          if (key === 'routeTransfer') return racingRt;
          const v = (target as unknown as Record<string | symbol, unknown>)[key];
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      (route as unknown as { prisma: unknown }).prisma = racingDb;
      await route.reverseForRefund(p.id, 5_000, 'rf_race_2');
      (route as unknown as { prisma: unknown }).prisma = db;

      expect(razorpay.reverseTransfer).toHaveBeenCalledWith(
        expect.objectContaining({ amountMinor: 5_000 }),
      );
      const row = await db!.routeTransfer.findUnique({ where: { paymentId: p.id } });
      expect(row!.unappliedRefundMinor).toBe(0);
    },
  );

  maybe(
    'Route: a share below the minimum is TOO_SMALL once, recorded once (no pay-by-hand alert), and carried in the open when the sum is below the minimum too',
    async () => {
      const { settlements, job, razorpay, audit } = build();
      const o = await org({ provider: 'razorpay' });
      const ev = await event(o);
      const tiny = await pay(o, ev, 50_000, 'razorpay');
      await pay(o, ev, 30_000, 'razorpay');
      await settlements.syncForEvent(ev.eventId);
      const r = await settlements.recordRefund(db as never, ev.eventId, 'inr', 49_950);
      await settlements.reverseRecordedRefund(r, { paymentId: tiny.id, causeId: 'rf_tiny' });

      await settlements.onPaymentSucceeded(ev.eventId);
      await settlements.onPaymentSucceeded(ev.eventId); // a second pass never re-alerts
      const row = await db!.routeTransfer.findUnique({ where: { paymentId: tiny.id } });
      expect(row!.status).toBe('TOO_SMALL');
      // Recorded once, and NOT an operator alert: it is paid automatically (a hand payment
      // on top would pay it twice).
      const recorded = (audit.record.mock.calls as unknown[][]).filter(
        (c) => (c[0] as { action?: string }).action === 'ROUTE_SHARE_BELOW_MINIMUM',
      );
      expect(recorded).toHaveLength(1);
      const alerts = (audit.record.mock.calls as unknown[][]).filter(
        (c) => (c[0] as { action?: string }).action === 'ROUTE_TRANSFER_ATTENTION',
      );
      expect(alerts).toHaveLength(0);
      expect(razorpay.createHeldPaymentTransfer).toHaveBeenCalledTimes(1);

      await complete(ev.eventId);
      await job.run();
      await job.run();
      const s = await settlementOf(ev.eventId);
      expect(s.status).toBe('TRANSFERRED');
      expect(s.transferredMinor).toBe(30_000);
      // The 50 is not dropped: carried on the settlement, recorded once, and no transfer tried.
      expect(s.owedBelowMinimumMinor).toBe(50);
      expect(s.carryPaidByAttemptId).toBeNull();
      expect(razorpay.createTransfer).not.toHaveBeenCalled();
      const carried = (audit.record.mock.calls as unknown[][]).filter(
        (c) => (c[0] as { action?: string }).action === 'ROUTE_BELOW_MINIMUM_CARRIED',
      );
      expect(carried).toHaveLength(1);
    },
  );

  async function twoTinySharesAndOneNormal(o: string) {
    const ev = await event(o);
    const t1 = await pay(o, ev, 50_000, 'razorpay');
    const t2 = await pay(o, ev, 50_000, 'razorpay');
    await pay(o, ev, 30_000, 'razorpay');
    return { ev, t1, t2 };
  }
  async function refundTiny(
    settlements: SettlementService,
    eventId: string,
    paymentId: string,
    cause: string,
  ) {
    const r = await settlements.recordRefund(db as never, eventId, 'inr', 49_940); // 60 left
    await settlements.reverseRecordedRefund(r, { paymentId, causeId: cause });
  }

  maybe(
    'Route: tiny shares summing to the minimum are paid in ONE direct transfer, paid only once settled',
    async () => {
      let topUpSettled = false;
      const getRouteTransfer = jest.fn(async (id: string) => ({
        status: 'processed',
        settlementStatus: id.startsWith('trf_topup_') && !topUpSettled ? 'pending' : 'settled',
        onHold: false,
        amountMinor: null,
        amountReversedMinor: null,
      }));
      const { settlements, job, razorpay } = build({ route: { getRouteTransfer } });
      const o = await org({ provider: 'razorpay' });
      const { ev, t1, t2 } = await twoTinySharesAndOneNormal(o);
      await settlements.syncForEvent(ev.eventId);
      await refundTiny(settlements, ev.eventId, t1.id, 'rf_t1');
      await refundTiny(settlements, ev.eventId, t2.id, 'rf_t2');
      await settlements.onPaymentSucceeded(ev.eventId);
      await complete(ev.eventId);
      await job.run();

      expect(razorpay.createTransfer).toHaveBeenCalledTimes(1);
      expect(razorpay.createTransfer).toHaveBeenCalledWith(
        expect.objectContaining({ amountMinor: 120, currency: 'inr' }),
      );
      let s = await settlementOf(ev.eventId);
      expect(s.status).toBe('TRANSFERRED');
      expect(s.transferredMinor).toBe(30_120);
      expect(s.payableMinor).toBe(30_120);
      expect(s.owedBelowMinimumMinor).toBe(0);
      // The held transfer settled, the direct one not yet: not paid.
      expect(s.transferConfirmedAt).toBeNull();
      const attempt = await db!.settlementTransferAttempt.findFirstOrThrow({
        where: { settlementId: s.id },
      });
      expect(attempt).toMatchObject({ status: 'SUCCEEDED', requestedMinor: 120 });

      topUpSettled = true;
      await job.run();
      s = await settlementOf(ev.eventId);
      expect(s.transferConfirmedAt).not.toBeNull();
      expect(razorpay.createTransfer).toHaveBeenCalledTimes(1);
    },
  );

  maybe(
    'Route: a direct transfer with no answer is UNKNOWN, lifts no hold, and is never resent',
    async () => {
      const createTransfer = jest.fn(async () => ({
        kind: 'INDETERMINATE',
        raw: { message: 'timeout' },
      }));
      const { settlements, job, razorpay } = build({ route: { createTransfer } });
      const o = await org({ provider: 'razorpay' });
      const { ev, t1, t2 } = await twoTinySharesAndOneNormal(o);
      await settlements.syncForEvent(ev.eventId);
      await refundTiny(settlements, ev.eventId, t1.id, 'rf_u1');
      await refundTiny(settlements, ev.eventId, t2.id, 'rf_u2');
      await settlements.onPaymentSucceeded(ev.eventId);
      await complete(ev.eventId);
      await job.run();

      let s = await settlementOf(ev.eventId);
      expect(s.status).toBe('FAILED');
      expect(razorpay.setRouteTransferHold).not.toHaveBeenCalled();
      const attempt = await db!.settlementTransferAttempt.findFirstOrThrow({
        where: { settlementId: s.id },
      });
      expect(attempt.status).toBe('UNKNOWN');

      await db!.settlement.update({
        where: { id: s.id },
        data: { nextAutoAttemptAt: new Date(0) },
      });
      await job.run();
      expect(createTransfer).toHaveBeenCalledTimes(1);
      s = await settlementOf(ev.eventId);
      expect(s.transferConfirmedAt).toBeNull();
    },
  );

  maybe('Route: a full reversal of the last unsettled transfer completes the payout', async () => {
    const getRouteTransfer = jest.fn(async () => ({
      status: 'processed',
      settlementStatus: 'pending',
      onHold: false,
      amountMinor: null,
      amountReversedMinor: null,
    }));
    const { settlements, job } = build({ route: { getRouteTransfer } });
    const o = await org({ provider: 'razorpay' });
    const ev = await event(o);
    const p = await pay(o, ev, 50_000, 'razorpay');
    await settlements.onPaymentSucceeded(ev.eventId);
    await complete(ev.eventId);
    await job.run();
    expect((await settlementOf(ev.eventId)).transferConfirmedAt).toBeNull();

    const r = await settlements.recordRefund(db as never, ev.eventId, 'inr', 50_000);
    await settlements.reverseRecordedRefund(r, { paymentId: p.id, causeId: 'rf_full' });
    const row = await db!.routeTransfer.findUnique({ where: { paymentId: p.id } });
    await settlements.applyRouteReversalEvidence(row!.providerTransferId!, 50_000);
    const s = await settlementOf(ev.eventId);
    expect(s.transferredMinor).toBe(0);
    expect(s.transferConfirmedAt).not.toBeNull();
  });

  maybe(
    'Route: a refund on a payment not yet linked to its settlement is recorded and netted',
    async () => {
      const { settlements, razorpay } = build();
      const o = await org({ provider: 'razorpay' });
      const ev = await event(o);
      await pay(o, ev, 30_000, 'razorpay');
      await settlements.syncForEvent(ev.eventId);
      const late = await pay(o, ev, 50_000, 'razorpay'); // not linked yet
      expect((await db!.payment.findUnique({ where: { id: late.id } }))!.settlementId).toBeNull();
      const r = await settlements.recordRefund(db as never, ev.eventId, 'inr', 20_000);
      await settlements.reverseRecordedRefund(r, { paymentId: late.id, causeId: 'rf_unlinked' });
      const row = await db!.routeTransfer.findUnique({ where: { paymentId: late.id } });
      expect(row).toMatchObject({ status: 'NOT_HELD', unappliedRefundMinor: 20_000 });

      await settlements.onPaymentSucceeded(ev.eventId);
      expect(razorpay.createHeldPaymentTransfer).toHaveBeenCalledWith(
        expect.objectContaining({ amountMinor: 30_000 }),
      );
      expect(razorpay.createHeldPaymentTransfer).not.toHaveBeenCalledWith(
        expect.objectContaining({ amountMinor: 50_000 }),
      );
    },
  );

  maybe('a Stripe transfer webhook never marks a MANUAL settlement paid', async () => {
    const { settlements } = build();
    const o = await org({ optIn: false });
    const ev = await event(o);
    await pay(o, ev, 10_000);
    await settlements.syncForEvent(ev.eventId);
    const s = await settlementOf(ev.eventId);
    expect(s.payoutMode).toBe('MANUAL');
    await db!.settlement.update({
      where: { id: s.id },
      data: { status: 'TRANSFERRED', providerTransferId: 'tr_manual_1' },
    });
    await db!.settlementTransferAttempt.create({
      data: {
        settlementId: s.id,
        requestedMinor: 10_000,
        currency: 'usd',
        provider: 'stripe',
        destinationAccountId: 'acct_x',
        idempotencyKey: `manual_${s.id}`,
        status: 'SUCCEEDED',
        providerTransferId: 'tr_manual_1',
      },
    });
    await settlements.confirmTransfer('tr_manual_1', { amountMinor: 10_000, source: 'WEBHOOK' });
    expect((await settlementOf(ev.eventId)).transferConfirmedAt).toBeNull();
  });

  // ── carried below-minimum amounts, across settlements (Route) ──────────────────────────

  /** An event of `o` whose only below-minimum share is `tinyMinor` paise, released by the job. */
  async function eventCarrying(
    o: string,
    tools: ReturnType<typeof build>,
    tinyMinor: number,
    now = new Date(),
  ) {
    const ev = await event(o);
    const tiny = await pay(o, ev, 50_000, 'razorpay');
    await pay(o, ev, 30_000, 'razorpay');
    await tools.settlements.syncForEvent(ev.eventId);
    const r = await tools.settlements.recordRefund(
      db as never,
      ev.eventId,
      'inr',
      50_000 - tinyMinor,
    );
    await tools.settlements.reverseRecordedRefund(r, { paymentId: tiny.id, causeId: `rf_${seq}` });
    await tools.settlements.onPaymentSucceeded(ev.eventId);
    await complete(ev.eventId);
    await tools.job.run(now);
    return ev;
  }

  maybe(
    'Route: amounts below Rs 1 accumulate across events and are paid ONCE, inside the transfer that takes the total to Rs 1',
    async () => {
      const tools = build();
      const o = await org({ provider: 'razorpay' });
      const a = await eventCarrying(o, tools, 50);
      const b = await eventCarrying(o, tools, 30);
      // 50 + 30 is still below the minimum: both carried, nothing transferred.
      expect(tools.razorpay.createTransfer).not.toHaveBeenCalled();
      expect((await settlementOf(a.eventId)).owedBelowMinimumMinor).toBe(50);
      expect((await settlementOf(b.eventId)).owedBelowMinimumMinor).toBe(30);

      const c = await eventCarrying(o, tools, 40);
      // 40 + 50 + 30 = 120: one direct transfer pays all three.
      expect(tools.razorpay.createTransfer).toHaveBeenCalledTimes(1);
      expect(tools.razorpay.createTransfer).toHaveBeenCalledWith(
        expect.objectContaining({ amountMinor: 120, currency: 'inr' }),
      );
      const sc = await settlementOf(c.eventId);
      const attempt = await db!.settlementTransferAttempt.findFirstOrThrow({
        where: { settlementId: sc.id },
      });
      expect(attempt).toMatchObject({
        status: 'SUCCEEDED',
        requestedMinor: 120,
        includedCarryMinor: 80,
      });
      // C's own 40 is paid in it; A and B point at the transfer that paid them.
      expect(sc.owedBelowMinimumMinor).toBe(0);
      expect(sc.transferredMinor).toBe(30_040);
      for (const ev of [a, b]) {
        const s = await settlementOf(ev.eventId);
        expect(s.carryPaidByAttemptId).toBe(attempt.id);
        expect(s.carryPaidAt).not.toBeNull();
      }

      // Never paid twice: more runs, and a fourth tiny event, never include A or B again.
      await tools.job.run();
      await tools.job.run();
      expect(tools.razorpay.createTransfer).toHaveBeenCalledTimes(1);
      await eventCarrying(o, tools, 20);
      expect(tools.razorpay.createTransfer).toHaveBeenCalledTimes(1);
      const carriedNow = await db!.settlement.aggregate({
        where: { organizationId: o, carryPaidByAttemptId: null },
        _sum: { owedBelowMinimumMinor: true },
      });
      expect(carriedNow._sum.owedBelowMinimumMinor).toBe(20);
    },
  );

  maybe(
    'Route: a refused carried-amount transfer gives every claim back (carried, never dropped); the retry pays it once',
    async () => {
      let refuse = true;
      const createTransfer = jest.fn(async () =>
        refuse
          ? { kind: 'REFUSED', message: 'Insufficient balance', raw: {} }
          : { kind: 'ACCEPTED', transferId: `trf_topup_${Date.now()}`, raw: {} },
      );
      const tools = build({ route: { createTransfer } });
      const o = await org({ provider: 'razorpay' });
      const a = await eventCarrying(o, tools, 70);
      const b = await eventCarrying(o, tools, 60);
      expect(createTransfer).toHaveBeenCalledTimes(1);
      let sa = await settlementOf(a.eventId);
      let sb = await settlementOf(b.eventId);
      expect(sa.carryPaidByAttemptId).toBeNull();
      expect(sa.owedBelowMinimumMinor).toBe(70);
      expect(sb.status).toBe('FAILED');

      refuse = false;
      await tools.job.run(new Date(Date.now() + 2 * 3600_000));
      expect(createTransfer).toHaveBeenCalledTimes(2);
      expect(createTransfer).toHaveBeenLastCalledWith(
        expect.objectContaining({ amountMinor: 130 }),
      );
      sa = await settlementOf(a.eventId);
      sb = await settlementOf(b.eventId);
      expect(sb.status).toBe('TRANSFERRED');
      expect(sa.carryPaidByAttemptId).not.toBeNull();
      const paid = await db!.settlementTransferAttempt.findMany({
        where: { settlementId: sb.id, status: 'SUCCEEDED' },
      });
      expect(paid).toHaveLength(1);
      expect(paid[0].includedCarryMinor).toBe(70);
      await tools.job.run(new Date(Date.now() + 4 * 3600_000));
      expect(createTransfer).toHaveBeenCalledTimes(2);
    },
  );

  maybe(
    'Route: a carried-amount transfer with no answer keeps its claims, so nothing is sent again',
    async () => {
      const createTransfer = jest.fn(async () => ({ kind: 'INDETERMINATE', raw: {} }));
      const tools = build({ route: { createTransfer } });
      const o = await org({ provider: 'razorpay' });
      const a = await eventCarrying(o, tools, 70);
      const b = await eventCarrying(o, tools, 60);
      expect(createTransfer).toHaveBeenCalledTimes(1);
      const attempt = await db!.settlementTransferAttempt.findFirstOrThrow({
        where: { settlement: { eventId: b.eventId } },
      });
      expect(attempt.status).toBe('UNKNOWN');
      expect((await settlementOf(a.eventId)).carryPaidByAttemptId).toBe(attempt.id);
      await tools.job.run(new Date(Date.now() + 2 * 3600_000));
      await tools.job.run(new Date(Date.now() + 4 * 3600_000));
      expect(createTransfer).toHaveBeenCalledTimes(1);
      // A third event cannot take A's carry either: it is claimed by the unresolved transfer.
      await eventCarrying(o, tools, 50);
      expect(createTransfer).toHaveBeenCalledTimes(1);
    },
  );

  // ── default-on automatic payouts ───────────────────────────────────────────────────────

  maybe(
    'a verified, approved organizer is switched to automatic payouts by the job; older events stay manual',
    async () => {
      const tools = build();
      const o = await org({ provider: 'stripe', optIn: false });
      await db!.organizerPaymentAccount.updateMany({
        where: { organizationId: o },
        data: { transfersActive: true },
      });
      const before = await event(o);
      await pay(o, before, 5_000);
      await tools.settlements.syncForEvent(before.eventId);
      expect((await settlementOf(before.eventId)).payoutMode).toBe('MANUAL');

      const report = await tools.job.run();
      expect(report.optedIn).toBe(1);
      const acct = await db!.organizerPaymentAccount.findFirstOrThrow({
        where: { organizationId: o },
      });
      expect(acct.automaticPayoutsAt).not.toBeNull();
      expect(acct.automaticPayoutsById).toBeNull();

      const after = await event(o);
      await pay(o, after, 5_000);
      await tools.settlements.syncForEvent(after.eventId);
      expect((await settlementOf(after.eventId)).payoutMode).toBe('AUTOMATIC');
      await pay(o, before, 5_000);
      await tools.settlements.syncForEvent(before.eventId);
      expect((await settlementOf(before.eventId)).payoutMode).toBe('MANUAL');
      expect((await tools.job.run()).optedIn).toBe(0);
    },
  );

  maybe('a Super Admin OFF stands: the job never switches that organizer back on', async () => {
    const tools = build();
    const o = await org({ provider: 'stripe', optIn: false });
    await db!.organizerPaymentAccount.updateMany({
      where: { organizationId: o },
      data: { transfersActive: true },
    });
    await tools.job.run();
    await tools.settlements.setAutomaticPayouts(admin, o, 'stripe', false);
    expect((await tools.job.run()).optedIn).toBe(0);
    let acct = await db!.organizerPaymentAccount.findFirstOrThrow({ where: { organizationId: o } });
    expect(acct.automaticPayoutsAt).toBeNull();
    expect(acct.automaticPayoutsOffAt).not.toBeNull();
    await tools.settlements.setAutomaticPayouts(admin, o, 'stripe', true);
    acct = await db!.organizerPaymentAccount.findFirstOrThrow({ where: { organizationId: o } });
    expect(acct.automaticPayoutsAt).not.toBeNull();
    expect(acct.automaticPayoutsOffAt).toBeNull();
  });

  maybe(
    'no automatic opt-in without approval, without an active Stripe transfers capability, without Route, or with the switches off',
    async () => {
      const pending = await org({ provider: 'stripe', optIn: false });
      await db!.organization.update({ where: { id: pending }, data: { status: 'PENDING' } });
      await db!.organizerPaymentAccount.updateMany({
        where: { organizationId: pending },
        data: { transfersActive: true },
      });
      const noTransfers = await org({ provider: 'stripe', optIn: false }); // transfersActive null
      const india = await org({ provider: 'razorpay', optIn: false });
      const offRoute = build({ routeEnabled: false });
      await offRoute.job.run();
      for (const o of [pending, noTransfers, india]) {
        const a = await db!.organizerPaymentAccount.findFirstOrThrow({
          where: { organizationId: o },
        });
        expect(a.automaticPayoutsAt).toBeNull();
      }
      // Switches off (PROD today): nothing is switched on, whatever the account says.
      expect(await optInVerifiedAccounts(db as never, { get: () => undefined }, undefined)).toBe(0);
      // Route on: the verified Indian organizer is switched on.
      await build().job.run();
      const a = await db!.organizerPaymentAccount.findFirstOrThrow({
        where: { organizationId: india },
      });
      expect(a.automaticPayoutsAt).not.toBeNull();
    },
  );
});
