import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PlatformEarningsSweepService } from './platform-earnings-sweep.service';
import { StripeMoneyPositionService } from './stripe-money-position.service';
import { ConnectedPayoutsService } from './connected-payouts.service';
import { OrganizerPayoutsService } from '../settlement/organizer-payouts.service';
import type { StripePayoutSnapshot } from './stripe-treasury.client';
import { StripeWebhookReviewService } from '../webhooks/stripe/stripe-webhook-review.service';

/**
 * integration-real-postgres - the platform earnings sweep and the organizer bank step against a
 * real database. Only Stripe is faked (a balance, a schedule, payouts). The rule under test:
 * the sweep pays out ONLY the company's own money; every organizer liability, open buyer refund
 * and the reserve stay in the Stripe balance.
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

const DAY = 24 * 60 * 60 * 1000;

describe('integration-real-postgres: platform earnings sweep + organizer bank payouts', () => {
  const url = loadDatabaseUrl();
  let db: Client | null = null;
  let available = false;
  const orgIds: string[] = [];
  const payoutKeys: string[] = [];
  const webhookIds: string[] = [];
  const userIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    if (!url) return;
    try {
      db = new PrismaClient({ datasources: { db: { url } } });
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch (err) {
      console.warn(`integration database unavailable: ${(err as Error).message.slice(-300)}`);
    }
  }, 60_000);

  afterAll(async () => {
    if (!available || !db) return;
    await db.platformPayout.deleteMany({ where: { idempotencyKey: { in: payoutKeys } } });
    await db.webhookEvent.deleteMany({ where: { id: { in: webhookIds } } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    for (const orgId of orgIds) {
      await db.connectedAccountPayout.deleteMany({ where: { organizationId: orgId } });
      await db.refund.deleteMany({ where: { organizationId: orgId } });
      await db.payoutAllocation.deleteMany({ where: { payout: { organizationId: orgId } } });
      await db.payout.deleteMany({ where: { organizationId: orgId } });
      await db.payment.deleteMany({ where: { booking: { organizationId: orgId } } });
      await db.settlement.deleteMany({ where: { organizationId: orgId } });
      await db.booking.deleteMany({ where: { organizationId: orgId } });
      await db.eventSession.deleteMany({ where: { event: { organizationId: orgId } } });
      await db.event.deleteMany({ where: { organizationId: orgId } });
      await db.venue.deleteMany({ where: { organizationId: orgId } });
      await db.organizerPaymentAccount.deleteMany({ where: { organizationId: orgId } });
      await db.organization.deleteMany({ where: { id: orgId } });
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

  async function org() {
    seq += 1;
    const stamp = `${Date.now()}-${seq}`;
    const o = await db!.organization.create({
      data: { name: `Sweep ${stamp}`, slug: `sweep-${stamp}`, status: 'APPROVED' },
    });
    orgIds.push(o.id);
    const acct = `acct_sweep_${stamp}`;
    await db!.organizerPaymentAccount.create({
      data: {
        organizationId: o.id,
        provider: 'stripe',
        providerAccountId: acct,
        onboardingStatus: 'ENABLED',
        payoutsEnabled: true,
        chargesEnabled: true,
        detailsSubmitted: true,
        automaticPayoutsAt: new Date(),
      },
    });
    return { orgId: o.id, acct };
  }

  async function event(orgId: string) {
    seq += 1;
    const venue = await db!.venue.create({
      data: { organizationId: orgId, name: `SV${seq}`, city: 'Sweeptown', country: 'Sweepland' },
    });
    const ev = await db!.event.create({
      data: {
        organizationId: orgId,
        venueId: venue.id,
        title: `Sweep ${seq}`,
        slug: `sweep-ev-${Date.now()}-${seq}`,
        category: 'Music',
        status: 'PUBLISHED' as never,
      },
    });
    const ends = new Date(Date.now() - 2 * DAY);
    const session = await db!.eventSession.create({
      data: { eventId: ev.id, startsAt: new Date(ends.getTime() - 3600_000), endsAt: ends },
    });
    return { eventId: ev.id, sessionId: session.id };
  }

  async function booking(
    orgId: string,
    ev: { eventId: string; sessionId: string },
    amount: number,
  ) {
    seq += 1;
    return db!.booking.create({
      data: {
        organizationId: orgId,
        eventId: ev.eventId,
        eventSessionId: ev.sessionId,
        buyerName: 'Buyer',
        buyerEmail: `buyer${seq}@sweep.test`,
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        holdExpiresAt: new Date(),
        subtotalMinor: amount,
        totalMinor: amount,
        currency: 'USD',
      } as never,
    });
  }

  async function payment(
    bookingId: string,
    amount: number,
    net: number,
    settlementId: string | null,
  ) {
    seq += 1;
    return db!.payment.create({
      data: {
        bookingId,
        provider: 'stripe',
        status: 'SUCCEEDED',
        amountMinor: amount,
        currency: 'USD',
        providerRef: `pi_sweep_${Date.now()}_${seq}`,
        organizerNetMinor: net,
        platformFeeMinor: amount - net,
        paidAt: new Date(),
        settlementId,
      },
    });
  }

  async function settlement(
    orgId: string,
    eventId: string,
    data: Record<string, unknown>,
  ): Promise<{ id: string }> {
    return db!.settlement.create({
      data: { organizationId: orgId, eventId, provider: 'stripe', currency: 'usd', ...data },
    });
  }

  function fakeStripe(over: Partial<Record<string, jest.Mock>> = {}) {
    let n = 0;
    return {
      configured: true,
      testMode: true,
      balance: jest.fn(),
      platformPayoutInterval: jest.fn(async () => 'manual'),
      createPlatformPayout: jest.fn(
        async (i: { amountMinor: number; currency: string; metadata: Record<string, string> }) => ({
          kind: 'ACCEPTED',
          payout: snap({
            id: `po_sweep_${Date.now()}_${++n}`,
            amountMinor: i.amountMinor,
            metadata: i.metadata,
          }),
        }),
      ),
      getPlatformPayout: jest.fn(),
      findPlatformPayoutByKey: jest.fn(async (): Promise<StripePayoutSnapshot | null> => null),
      listConnectedPayouts: jest.fn(async () => []),
      connectedPayoutTransferIds: jest.fn(async () => []),
      ...over,
    };
  }

  function snap(over: Partial<StripePayoutSnapshot>): StripePayoutSnapshot {
    return {
      id: 'po_x',
      amountMinor: 0,
      currency: 'usd',
      status: 'pending',
      automatic: false,
      arrivalDate: new Date(Date.now() + 2 * DAY),
      createdAt: new Date(),
      failureCode: null,
      failureMessage: null,
      metadata: {},
      ...over,
    };
  }

  /**
   * @param realWebhooks Read the real WebhookEvent table for the webhook guard. Off by default:
   *   the table is shared with suites running in parallel, so a stray FAILED row there must not
   *   decide the money assertions here. The guard's own tests turn it on.
   */
  function build(
    stripe: ReturnType<typeof fakeStripe>,
    cfg: Record<string, unknown> = {},
    realWebhooks = false,
  ) {
    const config = {
      get: (k: string) =>
        ({
          PLATFORM_EARNINGS_SWEEP_ENABLED: 'true',
          PLATFORM_SWEEP_RESERVE_BPS: 0,
          PLATFORM_SWEEP_RESERVE_FIXED_MINOR: 0,
          PLATFORM_SWEEP_MIN_PAYOUT_MINOR: 100,
          ...cfg,
        })[k],
    };
    const alerts = { notify: jest.fn(async () => ({})) };
    const audit = { record: jest.fn(async () => undefined) };
    const position = new StripeMoneyPositionService(db as never);
    const sweep = new PlatformEarningsSweepService(
      db as never,
      config as never,
      stripe as never,
      position,
      audit as never,
      alerts as never,
    );
    if (!realWebhooks) {
      jest
        .spyOn(sweep, 'webhooksBehind')
        .mockResolvedValue({ failed: 0, deadLettered: 0, waiting: 0 });
    }
    return { sweep, alerts, audit, position };
  }

  /**
   * One organization with money in every liability bucket:
   *   AUTOMATIC held 10000, AUTOMATIC due 5000 (eligible, not yet transferred),
   *   AUTOMATIC transferred in full (0), MANUAL 8000 with a PAID manual payout of 3000 (5000),
   *   a captured payment not yet in any settlement (700), an open buyer refund (400).
   */
  async function world() {
    const { orgId, acct } = await org();
    const e1 = await event(orgId);
    const e2 = await event(orgId);
    const e3 = await event(orgId);
    const e4 = await event(orgId);
    const e5 = await event(orgId);
    const held = await settlement(orgId, e1.eventId, {
      payoutMode: 'AUTOMATIC',
      status: 'HELD',
      grossSalesMinor: 10_000,
    });
    await payment((await booking(orgId, e1, 11_000)).id, 11_000, 10_000, held.id);
    const due = await settlement(orgId, e2.eventId, {
      payoutMode: 'AUTOMATIC',
      status: 'ELIGIBLE',
      grossSalesMinor: 5_000,
    });
    await payment((await booking(orgId, e2, 5_500)).id, 5_500, 5_000, due.id);
    const sent = await settlement(orgId, e3.eventId, {
      payoutMode: 'AUTOMATIC',
      status: 'TRANSFERRED',
      grossSalesMinor: 6_000,
      transferredMinor: 6_000,
      releasedMinor: 6_000,
      providerTransferId: `tr_sweep_${seq}`,
      connectedAccountId: acct,
      transferConfirmedAt: new Date(),
    });
    await payment((await booking(orgId, e3, 6_600)).id, 6_600, 6_000, sent.id);
    const manual = await settlement(orgId, e4.eventId, {
      payoutMode: 'MANUAL',
      status: 'ELIGIBLE',
      grossSalesMinor: 8_000,
    });
    const mb = await booking(orgId, e4, 8_800);
    await payment(mb.id, 8_800, 8_000, manual.id);
    await db!.payout.create({
      data: {
        organizationId: orgId,
        eventId: e4.eventId,
        netMinor: 3_000,
        currency: 'USD',
        status: 'PAID',
        paidAt: new Date(),
        allocatedFrom: new Date(),
        allocations: {
          create: {
            bookingId: mb.id,
            eventId: e4.eventId,
            currency: 'USD',
            allocatedNetMinor: 3_000,
            subtotalMinor: 3_000,
            discountMinor: 0,
            organizerFeeMinor: 0,
            refundShareMinor: 0,
            bookingFeeMinor: 0,
            paymentFeeMinor: 0,
          },
        },
      },
    });
    const lb = await booking(orgId, e5, 800);
    await payment(lb.id, 800, 700, null);
    await db!.refund.create({
      data: {
        bookingId: lb.id,
        organizationId: orgId,
        amountMinor: 400,
        status: 'APPROVED',
        reason: 'test',
      },
    });
    return {
      orgId,
      acct,
      sentTransferId: (await db!.settlement.findUnique({ where: { id: sent.id } }))!
        .providerTransferId as string,
      sentSettlementId: sent.id,
      organizerMinor: 10_000 + 5_000 + 0 + 5_000 + 700,
      refundMinor: 400,
    };
  }

  maybe('liabilities: each bucket from our own records', async () => {
    const w = await world();
    const { position } = build(fakeStripe());
    const l = (await position.liabilities(new Date(), { organizationIds: [w.orgId] })).get('usd')!;
    expect(l.automaticHeldMinor).toBe(10_000);
    expect(l.automaticDueMinor).toBe(5_000);
    expect(l.manualUnpaidMinor).toBe(5_000);
    expect(l.unlinkedPaymentsMinor).toBe(700);
    expect(l.totalMinor).toBe(w.organizerMinor);
    expect(l.refundLiabilityMinor).toBe(400);
    expect(l.inConnectedAccountsMinor).toBe(6_000);
    expect(l.paidToBankMinor).toBe(0);
    expect(l.recentCapturedMinor).toBe(11_000 + 5_500 + 6_600 + 8_800 + 800);
  });

  maybe(
    'pays out ONLY the company money, once per day; organizer money stays in Stripe',
    async () => {
      const w = await world();
      const extra = 2_500;
      const reserveBps = 1_000; // 10% of recent sales
      const recent = 11_000 + 5_500 + 6_600 + 8_800 + 800;
      const reserve = Math.ceil((recent * reserveBps) / 10_000);
      const availableMinor = w.organizerMinor + w.refundMinor + reserve + extra;
      const stripe = fakeStripe({
        balance: jest.fn(async () => [
          {
            currency: 'usd',
            availableMinor,
            pendingMinor: 999,
            availableBySource: { card: availableMinor },
          },
        ]),
      });
      const { sweep } = build(stripe, { PLATFORM_SWEEP_RESERVE_BPS: reserveBps });
      // Within the reserve window of the payments just made; a day no other test uses.
      const now = new Date(Date.now() + 40 * DAY);
      const day = now.toISOString().slice(0, 10);
      const key = `etg_platform_sweep_stripe_usd_${day}`;
      const run = await sweep.run(now, { organizationIds: [w.orgId] });
      payoutKeys.push(key);

      expect(run.currencies).toHaveLength(1);
      const r = run.currencies[0];
      expect(r.outcome).toBe('PAID_OUT');
      expect(r.amountMinor).toBe(extra);
      expect(stripe.createPlatformPayout).toHaveBeenCalledTimes(1);
      const call = stripe.createPlatformPayout.mock.calls[0][0];
      expect(call).toMatchObject({
        amountMinor: extra,
        currency: 'usd',
        idempotencyKey: key,
      });
      // What remains covers every organizer, the open refund and the reserve exactly.
      expect(availableMinor - call.amountMinor).toBe(w.organizerMinor + w.refundMinor + reserve);

      const row = await db!.platformPayout.findUnique({ where: { idempotencyKey: key } });
      expect(row).toMatchObject({
        amountMinor: extra,
        availableMinor,
        organizerLiabilityMinor: w.organizerMinor,
        refundLiabilityMinor: 400,
        reserveMinor: reserve,
        status: 'PENDING',
      });

      // Same day again: no second payout, whatever the balance says now.
      stripe.balance.mockResolvedValue([
        {
          currency: 'usd',
          availableMinor: availableMinor * 10,
          pendingMinor: 0,
          availableBySource: {},
        },
      ]);
      const again = await sweep.run(new Date(`${day}T23:59:00Z`), { organizationIds: [w.orgId] });
      expect(again.currencies[0].outcome).toBe('ALREADY_SWEPT_TODAY');
      expect(stripe.createPlatformPayout).toHaveBeenCalledTimes(1);

      // payout.paid webhook confirms it.
      const paid = await sweep.onPlatformPayoutEvent({
        id: row!.providerPayoutId!,
        status: 'paid',
        arrival_date: Math.floor(Date.UTC(2031, 0, 7) / 1000),
      });
      expect(paid).toBe('processed');
      const after = await db!.platformPayout.findUnique({ where: { id: row!.id } });
      expect(after!.status).toBe('PAID');
      expect(after!.paidAt!.toISOString()).toBe('2031-01-07T00:00:00.000Z');
    },
  );

  maybe('balance below what organizers are owed: nothing is paid out', async () => {
    const w = await world();
    const stripe = fakeStripe({
      balance: jest.fn(async () => [
        {
          currency: 'usd',
          availableMinor: w.organizerMinor - 1,
          pendingMinor: 50_000,
          availableBySource: {},
        },
      ]),
    });
    const { sweep } = build(stripe);
    const run = await sweep.run(new Date('2031-01-06T10:00:00Z'), { organizationIds: [w.orgId] });
    expect(run.currencies[0]).toMatchObject({ outcome: 'NOTHING_TO_PAY', amountMinor: 0 });
    expect(stripe.createPlatformPayout).not.toHaveBeenCalled();
  });

  maybe('platform schedule not manual: refuses and alerts, pays nothing', async () => {
    const w = await world();
    const stripe = fakeStripe({ platformPayoutInterval: jest.fn(async () => 'daily') });
    stripe.balance.mockResolvedValue([
      { currency: 'usd', availableMinor: 10_000_000, pendingMinor: 0, availableBySource: {} },
    ]);
    const { sweep, alerts } = build(stripe);
    const run = await sweep.run(new Date('2031-01-07T10:00:00Z'), { organizationIds: [w.orgId] });
    expect(run.skipped).toBe('SCHEDULE_NOT_MANUAL');
    expect(stripe.createPlatformPayout).not.toHaveBeenCalled();
    expect(alerts.notify).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'PLATFORM_PAYOUT_ATTENTION' }),
    );
  });

  maybe('flag off: does nothing at all', async () => {
    const stripe = fakeStripe();
    const { sweep } = build(stripe, { PLATFORM_EARNINGS_SWEEP_ENABLED: undefined });
    const run = await sweep.run();
    expect(run).toMatchObject({ enabled: false, currencies: [] });
    expect(stripe.balance).not.toHaveBeenCalled();
    expect(stripe.platformPayoutInterval).not.toHaveBeenCalled();
  });

  maybe('Stripe refuses: FAILED and an alert; a bank return later also alerts', async () => {
    const w = await world();
    const stripe = fakeStripe({
      createPlatformPayout: jest.fn(async () => ({
        kind: 'REFUSED',
        code: 'balance_insufficient',
        message: 'Insufficient funds',
      })),
    });
    stripe.balance.mockResolvedValue([
      {
        currency: 'usd',
        availableMinor: w.organizerMinor + 400 + 5_000,
        pendingMinor: 0,
        availableBySource: {},
      },
    ]);
    const { sweep, alerts } = build(stripe);
    const run = await sweep.run(new Date('2031-01-08T10:00:00Z'), { organizationIds: [w.orgId] });
    payoutKeys.push('etg_platform_sweep_stripe_usd_2031-01-08');
    expect(run.currencies[0].outcome).toBe('REFUSED');
    const row = await db!.platformPayout.findUnique({
      where: { idempotencyKey: 'etg_platform_sweep_stripe_usd_2031-01-08' },
    });
    expect(row).toMatchObject({ status: 'FAILED', failureCode: 'balance_insufficient' });
    expect(alerts.notify).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'PLATFORM_PAYOUT_ATTENTION', key: row!.id }),
    );
  });

  maybe('lost answer: UNKNOWN, found later by its key, never sent twice', async () => {
    const w = await world();
    const stripe = fakeStripe({
      createPlatformPayout: jest.fn(async () => ({ kind: 'INDETERMINATE' })),
    });
    stripe.balance.mockResolvedValue([
      {
        currency: 'usd',
        availableMinor: w.organizerMinor + 400 + 3_000,
        pendingMinor: 0,
        availableBySource: {},
      },
    ]);
    const { sweep } = build(stripe);
    const day = new Date('2031-01-09T10:00:00Z');
    const key = 'etg_platform_sweep_stripe_usd_2031-01-09';
    payoutKeys.push(key);
    const run = await sweep.run(day, { organizationIds: [w.orgId] });
    expect(run.currencies[0].outcome).toBe('UNKNOWN');
    // Backdate so the lookup grace has passed.
    await db!.platformPayout.update({
      where: { idempotencyKey: key },
      data: { createdAt: new Date(Date.now() - 10 * 60_000) },
    });
    stripe.findPlatformPayoutByKey.mockResolvedValue(
      snap({
        id: `po_found_${Date.now()}`,
        amountMinor: 3_000,
        status: 'in_transit',
        metadata: { etg_sweep_key: key },
      }),
    );
    const second = await sweep.run(new Date('2031-01-09T11:00:00Z'), {
      organizationIds: [w.orgId],
    });
    expect(second.reconciled).toBe(1);
    expect(second.currencies[0].outcome).toBe('ALREADY_SWEPT_TODAY');
    expect(stripe.createPlatformPayout).toHaveBeenCalledTimes(1);
    const row = await db!.platformPayout.findUnique({ where: { idempotencyKey: key } });
    expect(row!.status).toBe('IN_TRANSIT');
  });

  maybe(
    'organizer bank step: transfer vs paid to bank, from a Connect payout webhook',
    async () => {
      const w = await world();
      const stripe = fakeStripe({
        connectedPayoutTransferIds: jest.fn(async () => [w.sentTransferId]),
      });
      const connected = new ConnectedPayoutsService(db as never, stripe as never);
      const config = { get: (k: string) => (k.endsWith('ENABLED') ? 'true' : undefined) };
      const access = { assertMember: jest.fn(async () => undefined) };
      const organizer = new OrganizerPayoutsService(
        db as never,
        access as never,
        config as never,
        connected,
      );
      const user = { id: 'u' } as never;

      let rows = await organizer.settlements(user, w.orgId);
      const row = () => rows.find((r) => r.settlementId === w.sentSettlementId)!;
      expect(row().state).toBe('PAID');
      expect(row().bank).toEqual({ state: 'IN_STRIPE_ACCOUNT' });

      const payoutId = `po_conn_${Date.now()}`;
      const created = Math.floor(Date.now() / 1000);
      await connected.onConnectedPayoutEvent(w.acct, {
        id: payoutId,
        amount: 6_000,
        currency: 'usd',
        status: 'in_transit',
        automatic: true,
        arrival_date: Math.floor(Date.UTC(2031, 0, 12) / 1000),
        created,
      });
      rows = await organizer.settlements(user, w.orgId);
      expect(row().bank).toEqual({ state: 'ON_THE_WAY', expectedOn: '2031-01-12', payoutId });
      const stored = await db!.connectedAccountPayout.findUnique({
        where: { providerPayoutId: payoutId },
      });
      expect(stored).toMatchObject({ organizationId: w.orgId, transferIds: [w.sentTransferId] });

      await connected.onConnectedPayoutEvent(w.acct, {
        id: payoutId,
        amount: 6_000,
        currency: 'usd',
        status: 'paid',
        automatic: true,
        arrival_date: Math.floor(Date.UTC(2031, 0, 12) / 1000),
        created,
      });
      rows = await organizer.settlements(user, w.orgId);
      expect(row().bank).toEqual({ state: 'PAID_TO_BANK', paidOn: '2031-01-12', payoutId });
      // The items are read once, not on every event.
      expect(stripe.connectedPayoutTransferIds).toHaveBeenCalledTimes(1);
      // The settlement's own meaning is unchanged: PAID = transfer confirmed.
      expect(row().state).toBe('PAID');

      // The money position now counts it as paid to the bank.
      const l = (
        await new StripeMoneyPositionService(db as never).liabilities(new Date(), {
          organizationIds: [w.orgId],
        })
      ).get('usd')!;
      expect(l.paidToBankMinor).toBe(6_000);
      expect(l.inConnectedAccountsMinor).toBe(0);
    },
  );

  maybe('a failed organizer bank payout is shown with its reason', async () => {
    const w = await world();
    const stripe = fakeStripe({
      connectedPayoutTransferIds: jest.fn(async () => [w.sentTransferId]),
    });
    const connected = new ConnectedPayoutsService(db as never, stripe as never);
    await connected.onConnectedPayoutEvent(w.acct, {
      id: `po_fail_${Date.now()}`,
      amount: 6_000,
      currency: 'usd',
      status: 'failed',
      automatic: true,
      failure_code: 'account_closed',
      failure_message: 'The bank account has been closed.',
      created: Math.floor(Date.now() / 1000),
    });
    const s = await db!.settlement.findUnique({ where: { id: w.sentSettlementId } });
    const states = await connected.bankStates([s!]);
    expect(states.get(s!.id)).toMatchObject({
      state: 'BANK_PAYOUT_FAILED',
      reason: 'The bank account has been closed.',
    });
  });

  maybe('missed Connect webhook: reconciliation reads the account payouts', async () => {
    const w = await world();
    const pid = `po_recon_${Date.now()}`;
    const stripe = fakeStripe({
      listConnectedPayouts: jest.fn(async () => [
        snap({ id: pid, amountMinor: 6_000, status: 'paid', automatic: true }),
      ]),
      connectedPayoutTransferIds: jest.fn(async () => [w.sentTransferId]),
    });
    const connected = new ConnectedPayoutsService(db as never, stripe as never);
    const r = await connected.reconcile();
    expect(r.payouts).toBeGreaterThanOrEqual(1);
    expect(stripe.listConnectedPayouts).toHaveBeenCalledWith(w.acct, expect.any(Date));
    const stored = await db!.connectedAccountPayout.findUnique({
      where: { providerPayoutId: pid },
    });
    expect(stored).toMatchObject({ status: 'paid', transferIds: [w.sentTransferId] });
  });
  maybe(
    'a payment started at Stripe but not yet recorded as succeeded is organizer money',
    async () => {
      const w = await world();
      const e = await event(w.orgId);
      const b = await booking(w.orgId, e, 3_300);
      const p = await payment(b.id, 3_300, 3_000, null);
      await db!.payment.update({
        where: { id: p.id },
        data: { status: 'PROCESSING', providerPaymentIntentId: `pi_inflight_${seq}`, paidAt: null },
      });
      // Started but never sent to Stripe: no PaymentIntent, nothing can be in the balance.
      const b2 = await booking(w.orgId, e, 9_900);
      const p2 = await payment(b2.id, 9_900, 9_000, null);
      await db!.payment.update({ where: { id: p2.id }, data: { status: 'REQUIRES_PAYMENT' } });

      const stripe = fakeStripe({
        balance: jest.fn(async () => [
          {
            currency: 'usd',
            // Exactly what our records say is owed, plus the in-flight charge (in full).
            availableMinor: w.organizerMinor + w.refundMinor + 3_300,
            pendingMinor: 0,
            availableBySource: {},
          },
        ]),
      });
      const { sweep, position } = build(stripe);
      const l = (await position.liabilities(new Date(), { organizationIds: [w.orgId] })).get(
        'usd',
      )!;
      expect(l.inFlightPaymentsMinor).toBe(3_300);
      expect(l.totalMinor).toBe(w.organizerMinor + 3_300);

      const now = new Date(Date.now() + 41 * DAY);
      payoutKeys.push(`etg_platform_sweep_stripe_usd_${now.toISOString().slice(0, 10)}`);
      const run = await sweep.run(now, { organizationIds: [w.orgId] });
      expect(run.currencies[0].outcome).toBe('NOTHING_TO_PAY');
      expect(stripe.createPlatformPayout).not.toHaveBeenCalled();
    },
  );

  maybe('a failed or dead-lettered Stripe webhook holds the sweep and alerts', async () => {
    const w = await world();
    for (const status of ['FAILED', 'DEAD_LETTER'] as const) {
      seq += 1;
      const ev = await db!.webhookEvent.create({
        data: {
          provider: 'stripe',
          providerEventId: `evt_sweep_guard_${Date.now()}_${seq}`,
          eventType: 'payment_intent.succeeded',
          processingStatus: status,
        },
      });
      webhookIds.push(ev.id);
      const stripe = fakeStripe({
        balance: jest.fn(async () => [
          { currency: 'usd', availableMinor: 10_000_000, pendingMinor: 0, availableBySource: {} },
        ]),
      });
      const { sweep, alerts } = build(stripe, {}, true);
      const run = await sweep.run(new Date(Date.now() + 42 * DAY), {
        organizationIds: [w.orgId],
      });
      expect(run.skipped).toBe('WEBHOOKS_BEHIND');
      expect(run.currencies).toHaveLength(0);
      expect(stripe.createPlatformPayout).not.toHaveBeenCalled();
      expect(stripe.balance).not.toHaveBeenCalled();
      expect(alerts.notify).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'PLATFORM_PAYOUT_ATTENTION' }),
      );
      await db!.webhookEvent.update({
        where: { id: ev.id },
        data: { processingStatus: 'PROCESSED' },
      });
    }
  });

  maybe('an old dead letter is named in the alert and cleared by Mark reviewed', async () => {
    seq += 1;
    const providerEventId = `evt_sweep_reviewed_${Date.now()}_${seq}`;
    const piId = `pi_sweep_reviewed_${Date.now()}_${seq}`;
    const ev = await db!.webhookEvent.create({
      data: {
        provider: 'stripe',
        providerEventId,
        eventType: 'payment_intent.payment_failed',
        processingStatus: 'DEAD_LETTER',
        payload: { object: { id: piId } },
        attempts: 6,
        errorMessage: 'Booking not found',
        // Months old: age alone never clears it, a person does.
        createdAt: new Date(Date.now() - 120 * DAY),
      },
    });
    webhookIds.push(ev.id);
    const { sweep, alerts } = build(fakeStripe(), {}, true);
    const now = new Date(Date.now() + 43 * DAY);
    expect((await sweep.blockingWebhooks(now, 1000)).map((b) => b.id)).toContain(ev.id);
    const run = await sweep.run(now);
    expect(run.skipped).toBe('WEBHOOKS_BEHIND');
    const facts = (
      alerts.notify.mock.calls[0] as unknown as [{ facts: Record<string, unknown> }]
    )[0].facts;
    expect(String(facts.blockingEvents)).toMatch(/evt_/);

    const audit = { record: jest.fn(async () => undefined) };
    const superAdmin = await db!.user.create({
      data: {
        email: `sweep-super-${Date.now()}-${seq}@test.invalid`,
        fullName: 'Sweep Super',
        passwordHash: 'x',
        roles: ['SUPER_ADMIN'],
      },
    });
    userIds.push(superAdmin.id);
    // Stripe says the PaymentIntent never took money, and we hold no payment for it: closing
    // the event without applying it changes nothing.
    const stripe = {
      configured: true,
      paymentIntentState: jest.fn(async () => ({
        status: 'canceled',
        amountReceivedMinor: 0,
        amountRefundedMinor: 0,
      })),
    };
    const review = new StripeWebhookReviewService(
      db as never,
      { process: jest.fn() } as never,
      audit as never,
      stripe as never,
    );
    await review.markReviewed(
      { id: superAdmin.id } as never,
      ev.id,
      'booking deleted by organizer',
    );
    expect(stripe.paymentIntentState).toHaveBeenCalledWith(piId);
    const after = await db!.webhookEvent.findUnique({ where: { id: ev.id } });
    expect(after!.processingStatus).toBe('IGNORED');
    expect(after!.errorMessage).toMatch(/Marked reviewed by an admin: booking deleted/);
    expect((await sweep.blockingWebhooks(now, 1000)).map((b) => b.id)).not.toContain(ev.id);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'WEBHOOK_MARKED_REVIEWED', entityId: ev.id }),
    );
  });

  maybe(
    'a Stripe webhook waiting longer than the limit holds the sweep; a fresh one does not',
    async () => {
      seq += 1;
      const ev = await db!.webhookEvent.create({
        data: {
          provider: 'stripe',
          providerEventId: `evt_sweep_wait_${Date.now()}_${seq}`,
          eventType: 'payment_intent.succeeded',
          processingStatus: 'RECEIVED',
        },
      });
      webhookIds.push(ev.id);
      const { sweep } = build(fakeStripe(), { PLATFORM_SWEEP_WEBHOOK_STALE_MINUTES: 30 }, true);
      const fresh = await sweep.webhooksBehind(new Date(ev.createdAt.getTime() + 29 * 60_000));
      const stale = await sweep.webhooksBehind(new Date(ev.createdAt.getTime() + 31 * 60_000));
      expect(stale.waiting - fresh.waiting).toBeGreaterThanOrEqual(1);
      await db!.webhookEvent.update({
        where: { id: ev.id },
        data: { processingStatus: 'PROCESSED' },
      });
    },
  );
});
