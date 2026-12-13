import { AnalyticsService } from '../analytics/analytics.service';
import type { ProcessingFeeLookup } from '../payments/provider/payment-provider.interface';
import { PayoutsService } from '../payouts/payouts.service';
import {
  Client,
  World,
  cleanWorld,
  loadDatabaseUrl,
  makeWorld,
  newClient,
  payoutsServiceFor,
  sell,
  settledPayment,
} from '../payouts/payout-scoping.fixture';
import { CancellationCostService, RETRY_AFTER_MS } from './cancellation-cost.service';

/**
 * integration-real-postgres - the organizer bears the ACTUAL payment processing cost of THEIR
 * cancellation, charged once per payment (owner policy 2026-12-12).
 *
 * Through the real `CancellationCostService` (rows written by Postgres under its unique keys), the
 * real payout writer (`generate`: payouts and allocations), the real Finance read (`summary`) and
 * the real Overview read (`AnalyticsService.organizer`). The provider is a stub that answers with
 * a fee; every expected figure is written out by hand in paise / cents.
 *
 * Each case has its own world, so one cannot feed another. Skips when no DB.
 */
describe('integration-real-postgres: organizer cancellation processing cost', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let payouts: PayoutsService;
  let analytics: AnalyticsService;
  const worlds: World[] = [];
  const owner = { id: 'cost-itest-owner', roles: [] } as never;
  const stamp = Date.now();
  let seq = 0;

  /** What the stub provider says, per payment ref. Default: Rs 2.36 (2% + 18% GST on Rs 100). */
  const fees = new Map<string, ProcessingFeeLookup | Error>();
  const asked: string[] = [];
  const payments = {
    providerProcessingFee: async (ref: string): Promise<ProcessingFeeLookup> => {
      asked.push(ref);
      const f = fees.get(ref);
      if (f instanceof Error) throw f;
      return (
        f ?? {
          kind: 'KNOWN',
          feeMinor: 236,
          taxMinor: 36,
          currency: 'INR',
          source: 'razorpay_payment_fee',
        }
      );
    },
  };
  let costs: CancellationCostService;

  const guard = () => {
    if (!available) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] test skipped - DB unavailable');
      return false;
    }
    return true;
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

  async function newWorld() {
    seq += 1;
    const world = await makeWorld(db!, `cost-${stamp}-${seq}`);
    worlds.push(world);
    return world;
  }

  /** A sale whose buyer paid Rs 3 booking + payment fees on top of the ticket (CUSTOMER_PAYS). */
  async function sellWithFees(
    w: World,
    eventId: string,
    subtotalMinor: number,
    opts: {
      buyerFeesMinor?: number;
      organizerFeeMinor?: number;
      sessionId?: string;
      provider?: 'razorpay' | 'stripe';
      currency?: string;
      paymentMethod?: 'ONLINE' | 'CASH';
    } = {},
  ) {
    const b = await sell(
      db!,
      w,
      w.orgA,
      eventId,
      { subtotalMinor, organizerFeeMinor: opts.organizerFeeMinor ?? 0 },
      { payment: false },
    );
    const fee = opts.buyerFeesMinor ?? 300;
    const updated = await db!.booking.update({
      where: { id: b.id },
      data: {
        bookingFeeMinor: fee,
        totalMinor: subtotalMinor + fee,
        ...(opts.currency ? { currency: opts.currency } : {}),
        ...(opts.paymentMethod ? { paymentMethod: opts.paymentMethod } : {}),
        ...(opts.sessionId ? { eventSessionId: opts.sessionId } : {}),
      },
    });
    if ((opts.paymentMethod ?? 'ONLINE') === 'ONLINE') {
      await settledPayment(db!, updated, opts.provider ?? 'razorpay');
    }
    return updated;
  }

  /** A refund as `RefundsService` writes it: a cancellation returns everything and is flagged. */
  async function refund(
    w: World,
    bookingId: string,
    amountMinor: number,
    opts: {
      platformFeeRefundedMinor?: number;
      byOrganizer?: boolean;
      status?: 'COMPLETED' | 'PROCESSING' | 'REQUESTED';
    } = {},
  ) {
    return db!.refund.create({
      data: {
        bookingId,
        organizationId: w.orgA,
        amountMinor,
        platformFeeRefundedMinor: opts.platformFeeRefundedMinor ?? 0,
        cancelledByOrganizer: opts.byOrganizer ?? false,
        status: opts.status ?? 'COMPLETED',
        reason: 'cost-itest',
      },
    });
  }

  async function cancelledDate(eventId: string) {
    const s = await db!.eventSession.create({
      data: {
        eventId,
        startsAt: new Date(Date.now() - 80_000_000),
        endsAt: new Date(Date.now() - 76_000_000),
        status: 'CANCELLED',
      },
    });
    return s.id;
  }

  async function cancelWholeEvent(eventId: string) {
    await db!.event.update({ where: { id: eventId }, data: { status: 'CANCELLED' } });
    await db!.eventSession.updateMany({ where: { eventId }, data: { status: 'CANCELLED' } });
  }

  const paymentRef = async (bookingId: string) =>
    (await db!.payment.findUniqueOrThrow({ where: { bookingId } })).providerRef!;

  const costRows = (w: World) =>
    db!.cancellationProcessingCost.findMany({ where: { organizationId: w.orgA } });

  interface PayoutRow {
    id: string;
    grossMinor: number;
    refundMinor: number;
    netMinor: number;
    allocations: { bookingId: string; allocatedNetMinor: number; refundShareMinor: number }[];
  }
  const payoutRows = (w: World): Promise<PayoutRow[]> =>
    db!.payout.findMany({
      where: { organizationId: w.orgA },
      orderBy: { createdAt: 'asc' },
      include: { allocations: true },
    });

  function expectAllocationsExplain(p: {
    netMinor: number;
    refundMinor: number;
    allocations: { allocatedNetMinor: number; refundShareMinor: number }[];
  }) {
    expect(p.allocations.reduce((s, a) => s + a.allocatedNetMinor, 0)).toBe(p.netMinor);
    expect(p.allocations.reduce((s, a) => s + a.refundShareMinor, 0)).toBe(p.refundMinor);
  }

  beforeAll(async () => {
    if (!url) return;
    db = newClient(url);
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      return;
    }
    payouts = payoutsServiceFor(db);
    costs = new CancellationCostService(db as never, payments as never);
    analytics = new AnalyticsService(
      db as never,
      { assertMember: async () => undefined } as never,
      {} as never,
    );
    jest
      .spyOn(
        analytics as unknown as { canViewFinancials: () => Promise<boolean> },
        'canViewFinancials',
      )
      .mockResolvedValue(true);
  }, 60_000);

  beforeEach(() => {
    fees.clear();
    asked.length = 0;
  });

  afterAll(async () => {
    if (!db || !available) return;
    for (const world of worlds) await cleanWorld(db, world);
    await db.$disconnect();
  }, 60_000);

  it('(a) one cancelled date of an event that completes: the payout also takes the actual Razorpay fee', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const off = await cancelledDate(w.a1);
    await sellWithFees(w, w.a1, 50_000); // the date that went ahead
    const lost = await sellWithFees(w, w.a1, 10_000, { sessionId: off });
    // Organizer cancelled: Rs 103 back, Rs 3 of it fees.
    await refund(w, lost.id, 10_300, { platformFeeRefundedMinor: 300, byOrganizer: true });

    expect(await costs.sweep()).toMatchObject({ recorded: 1, charged: 1 });
    const [row] = await costRows(w);
    expect(row).toMatchObject({
      status: 'CHARGED',
      amountMinor: 236,
      providerTaxMinor: 36,
      source: 'razorpay_payment_fee',
      bookingId: lost.id,
      currency: 'INR',
    });
    expect(asked).toEqual([await paymentRef(lost.id)]);

    await payouts.generate(owner, w.orgA);
    const [payout, ...rest] = await payoutRows(w);
    expect(rest).toHaveLength(0);
    // 60 000 sold - 10 000 ticket money returned - 236 processing. Before: 50 000 (platform paid).
    expect(payout.grossMinor).toBe(60_000);
    expect(payout.refundMinor).toBe(10_236);
    expect(payout.netMinor).toBe(49_764);
    expectAllocationsExplain(payout);
    expect(payout.allocations.find((a) => a.bookingId === lost.id)!.refundShareMinor).toBe(10_236);

    // The Overview takes the same figure off, as its own named part.
    const overview = (await analytics.organizer(owner, w.orgA)).revenue!.find(
      (r) => r.currency === 'INR',
    ) as unknown as Record<string, number>;
    expect(overview.cancellationProcessingMinor).toBe(236);
    expect(overview.refundedSalesMinor).toBe(10_000);
    expect(overview.netMinor).toBe(49_764);
    const summary = await payouts.summary(owner, w.orgA);
    expect(summary.cancellationCosts).toEqual([{ currency: 'INR', chargedMinor: 236, pending: 0 }]);
  });

  it('(b) a whole cancelled event that never pays out: the cost is owed back (negative payout)', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const a = await sellWithFees(w, w.a1, 100_000, { buyerFeesMinor: 3_000 });
    const b = await sellWithFees(w, w.a1, 100_000, { buyerFeesMinor: 3_000 });
    await cancelWholeEvent(w.a1);
    fees.set(await paymentRef(a.id), {
      kind: 'KNOWN',
      feeMinor: 2_431,
      taxMinor: 371,
      currency: 'INR',
      source: 'razorpay_payment_fee',
    });
    fees.set(await paymentRef(b.id), {
      kind: 'KNOWN',
      feeMinor: 2_431,
      taxMinor: 371,
      currency: 'INR',
      source: 'razorpay_payment_fee',
    });
    for (const bk of [a, b]) {
      await refund(w, bk.id, 103_000, { platformFeeRefundedMinor: 3_000, byOrganizer: true });
    }
    await costs.sweep();

    await payouts.generate(owner, w.orgA);
    const [payout, ...rest] = await payoutRows(w);
    expect(rest).toHaveLength(0);
    // No revenue (a cancelled event never settles), only the two fees: owed by the organizer.
    expect(payout.grossMinor).toBe(0);
    expect(payout.refundMinor).toBe(4_862);
    expect(payout.netMinor).toBe(-4_862);
    expectAllocationsExplain(payout);
    // Each a clawback allocation: no sale, the cost alone.
    expect(payout.allocations.map((x) => x.refundShareMinor).sort()).toEqual([2_431, 2_431]);

    // Raised again: the ledger already took it, so nothing new (charged once).
    await payouts.markPaid(owner, payout.id).catch(() => undefined);
    await payouts.generate(owner, w.orgA).catch(() => []);
    expect(await payoutRows(w)).toHaveLength(1);
  });

  it('(c) already paid out: the ticket money and the fee both come off the next payout', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const lost = await sellWithFees(w, w.a1, 30_000);
    await payouts.generate(owner, w.orgA);
    const [first] = await payoutRows(w);
    expect(first.netMinor).toBe(30_000);
    await payouts.markPaid(owner, first.id);

    await tick();
    await refund(w, lost.id, 30_300, { platformFeeRefundedMinor: 300, byOrganizer: true });
    await db!.booking.update({ where: { id: lost.id }, data: { status: 'REFUNDED' } });
    await sellWithFees(w, w.a2, 5_000);
    await costs.sweep();
    await tick();

    await payouts.generate(owner, w.orgA);
    const [, second, ...rest] = await payoutRows(w);
    expect(rest).toHaveLength(0);
    // 5 000 new - 30 000 clawed back - 236 processing: the organizer owes the rest.
    expect(second.netMinor).toBe(-25_236);
    expectAllocationsExplain(second);
  });

  it('(d) insufficient balance: the cost exceeds what is owed and the payout goes negative', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const off = await cancelledDate(w.a1);
    await sellWithFees(w, w.a1, 100); // Rs 1 of revenue to pay out
    const lost = await sellWithFees(w, w.a1, 10_000, { sessionId: off });
    fees.set(await paymentRef(lost.id), {
      kind: 'KNOWN',
      feeMinor: 500,
      taxMinor: 76,
      currency: 'INR',
      source: 'razorpay_payment_fee',
    });
    await refund(w, lost.id, 10_300, { platformFeeRefundedMinor: 300, byOrganizer: true });
    await costs.sweep();
    await payouts.generate(owner, w.orgA);
    const [payout] = await payoutRows(w);
    expect(payout.netMinor).toBe(100 - 500);
  });

  it('(e) never twice: re-run sweeps, two refund rows on one booking, racing workers', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const off = await cancelledDate(w.a1);
    const bk = await sellWithFees(w, w.a1, 10_000, { sessionId: off });
    // A booking refunded in TWO organizer-cancellation rows (e.g. tickets in two passes).
    await refund(w, bk.id, 5_000, { platformFeeRefundedMinor: 0, byOrganizer: true });
    await refund(w, bk.id, 5_300, { platformFeeRefundedMinor: 300, byOrganizer: true });

    // Three workers racing, then the sweep again (a re-run of the cancellation fan-out pass).
    await Promise.all([costs.record(), costs.record(), costs.record()]);
    await costs.sweep();
    await costs.sweep();
    const rows = await costRows(w);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('CHARGED');
    // The provider was asked once: a CHARGED row is never asked about again.
    expect(asked).toHaveLength(1);

    // The database itself refuses a second row for the same payment, whatever the code does.
    const other = await db!.refund.findFirstOrThrow({
      where: { bookingId: bk.id, id: { not: rows[0].refundId } },
    });
    await expect(
      db!.cancellationProcessingCost.create({
        data: {
          paymentId: rows[0].paymentId,
          bookingId: bk.id,
          refundId: other.id,
          organizationId: w.orgA,
          currency: 'INR',
          status: 'CHARGED',
          amountMinor: 236,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });

    await payouts.generate(owner, w.orgA);
    const [payout] = await payoutRows(w);
    // Cancelled-date booking on a completed event: 10 000 sold, 10 000 ticket back, 236 once.
    expect(payout.netMinor).toBe(-236);
    expectAllocationsExplain(payout);
  });

  it('(f) a refund that has not completed costs nothing yet; it is charged once it completes', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const bk = await sellWithFees(w, w.a1, 10_000);
    const r = await refund(w, bk.id, 10_300, {
      platformFeeRefundedMinor: 300,
      byOrganizer: true,
      status: 'PROCESSING',
    });
    expect(await costs.record()).toBe(0);
    // The provider answer was lost and the refund resent; it completes on the retry.
    await db!.refund.update({ where: { id: r.id }, data: { status: 'COMPLETED' } });
    expect(await costs.record()).toBe(1);
    expect(await costs.record()).toBe(0);
    expect(await costRows(w)).toHaveLength(1);
  });

  it('(g) partial buyer refund first, then the organizer cancels: the whole fee, once', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const off = await cancelledDate(w.a1);
    // Two tickets of Rs 50; the buyer returns one (fees kept), then the show is cancelled.
    const bk = await sellWithFees(w, w.a1, 10_000, { sessionId: off });
    await refund(w, bk.id, 5_000); // buyer's own refund: no organizer cost on it
    await refund(w, bk.id, 5_300, { platformFeeRefundedMinor: 300, byOrganizer: true });
    await costs.sweep();
    const rows = await costRows(w);
    expect(rows).toHaveLength(1);
    expect(rows[0].amountMinor).toBe(236);
    await payouts.generate(owner, w.orgA);
    const [payout] = await payoutRows(w);
    expect(payout.netMinor).toBe(10_000 - 10_000 - 236);
  });

  it('(h) a buyer-initiated refund never charges the organizer', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const bk = await sellWithFees(w, w.a1, 10_000);
    await refund(w, bk.id, 10_000);
    expect((await costs.sweep()).recorded).toBe(0);
    expect(await costRows(w)).toHaveLength(0);
    expect(asked).toHaveLength(0);
  });

  it('(i) cash sales and fee-absorbing organizers: no provider cost charged', async () => {
    if (!guard()) return;
    const w = await newWorld();
    // A counter sale has no payment and no provider; a cancellation never reaches it as a refund,
    // but even a stray flagged row does not charge.
    const cash = await sellWithFees(w, w.a1, 10_000, { paymentMethod: 'CASH' });
    await refund(w, cash.id, 10_000, { byOrganizer: true });
    // ORGANIZER_PAYS: the organizer already bears the fees, so processing is not charged twice.
    const absorbed = await sellWithFees(w, w.a1, 10_000, {
      buyerFeesMinor: 0,
      organizerFeeMinor: 300,
    });
    await refund(w, absorbed.id, 10_000, { byOrganizer: true });
    await costs.sweep();
    const rows = await costRows(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ bookingId: absorbed.id, status: 'WAIVED', amountMinor: null });
    expect(asked).toHaveLength(0);
  });

  it('(j) Stripe US: the balance-transaction fee in USD is charged in USD', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const off = await cancelledDate(w.a1);
    const bk = await sellWithFees(w, w.a1, 5_000, {
      sessionId: off,
      provider: 'stripe',
      currency: 'USD',
    });
    fees.set(await paymentRef(bk.id), {
      kind: 'KNOWN',
      feeMinor: 182, // 2.9% + 30c on $51.00
      taxMinor: 0,
      currency: 'USD',
      source: 'stripe_balance_transaction',
    });
    await refund(w, bk.id, 5_300, { platformFeeRefundedMinor: 300, byOrganizer: true });
    await costs.sweep();
    const [row] = await costRows(w);
    expect(row).toMatchObject({ status: 'CHARGED', amountMinor: 182, currency: 'USD' });
    const summary = await payouts.summary(owner, w.orgA);
    expect(summary.cancellationCosts).toEqual([{ currency: 'USD', chargedMinor: 182, pending: 0 }]);
  });

  it('(k) unknown fee: nothing is charged, the booking is held from payouts, retried later', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const off = await cancelledDate(w.a1);
    await sellWithFees(w, w.a1, 50_000);
    const lost = await sellWithFees(w, w.a1, 10_000, { sessionId: off });
    const ref = await paymentRef(lost.id);
    fees.set(ref, new Error('Razorpay timed out'));
    await refund(w, lost.id, 10_300, { platformFeeRefundedMinor: 300, byOrganizer: true });

    const t0 = new Date();
    await costs.sweep({ now: t0 });
    let [row] = await costRows(w);
    expect(row).toMatchObject({ status: 'PENDING', amountMinor: null, attempts: 1 });
    expect(row.note).toContain('could not be asked');

    // Asked again too soon: left alone, so a provider that is down is not hammered.
    await costs.resolvePending(50, new Date(t0.getTime() + 1_000));
    expect(asked).toHaveLength(1);

    // Held: the payout pays the other sale only and neither the cancelled booking nor a guess.
    await payouts.generate(owner, w.orgA);
    let [payout] = await payoutRows(w);
    expect(payout.netMinor).toBe(50_000);
    expect(payout.allocations.some((a) => a.bookingId === lost.id)).toBe(false);
    expect((await payouts.summary(owner, w.orgA)).cancellationCosts).toEqual([
      { currency: 'INR', chargedMinor: 0, pending: 1 },
    ]);
    await payouts.markPaid(owner, payout.id);

    // A currency the booking is not in is not accepted either.
    fees.set(ref, {
      kind: 'KNOWN',
      feeMinor: 3,
      taxMinor: 0,
      currency: 'USD',
      source: 'stripe_balance_transaction',
    });
    await costs.resolvePending(50, new Date(t0.getTime() + RETRY_AFTER_MS + 1_000));
    [row] = await costRows(w);
    expect(row.status).toBe('PENDING');
    expect(row.note).toContain('USD');

    // The provider answers: charged, and the next payout takes it with the held booking.
    fees.delete(ref);
    await costs.resolvePending(50, new Date(t0.getTime() + 2 * RETRY_AFTER_MS + 2_000));
    [row] = await costRows(w);
    expect(row).toMatchObject({ status: 'CHARGED', amountMinor: 236, attempts: 3 });
    await tick();
    await payouts.generate(owner, w.orgA);
    const rows = await payoutRows(w);
    expect(rows).toHaveLength(2);
    payout = rows[1];
    expect(payout.netMinor).toBe(10_000 - 10_236);
    expectAllocationsExplain(payout);
  });
});
