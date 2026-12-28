import { AnalyticsService } from '../analytics/analytics.service';
import { BusinessReportsService } from '../analytics/business-reports.service';
import { AuditService } from '../audit/audit.service';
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
import {
  CancellationCostService,
  PENDING_ALERT_AFTER_MS,
  RETRY_AFTER_MS,
} from './cancellation-cost.service';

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
  let reports: BusinessReportsService;
  /** The finance person who settles a cost by hand (an audit row names them). */
  let financeUserId = '';
  /** A back-office user who also belongs to the organizer: never independent of it. */
  let memberUserId = '';
  /** Ops alerts the service raised, as the real OpsAlertService would receive them. */
  const alerts: { kind: string; key: string; facts: Record<string, unknown> }[] = [];
  const opsAlerts = {
    notify: async (a: { kind: string; key: string; facts: Record<string, unknown> }) => {
      alerts.push(a);
      return { sent: true };
    },
  };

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

  type Decision = {
    responsibility:
      'ORGANIZER_CANCELLED' | 'ADMIN_ORGANIZER_FAULT' | 'ADMIN_PLATFORM_FAULT' | 'ADMIN_OTHER';
    costBearer: 'ORGANIZER' | 'PLATFORM';
  };
  const ORGANIZER_CANCELLED: Decision = {
    responsibility: 'ORGANIZER_CANCELLED',
    costBearer: 'ORGANIZER',
  };

  /**
   * Record on the booking's show who answered for its cancellation, as `ShowsService.cancelShow`
   * does in the cancelling write. 'UNDECIDED' leaves it unrecorded (a legacy cancellation).
   */
  async function decideShow(bookingId: string, decision: Decision | 'UNDECIDED') {
    if (decision === 'UNDECIDED') return;
    const b = await db!.booking.findUniqueOrThrow({ where: { id: bookingId } });
    if (!b.eventSessionId) throw new Error('booking without a show');
    await db!.eventSession.updateMany({
      where: { id: b.eventSessionId, cancellationResponsibility: null },
      data: {
        cancellationResponsibility: decision.responsibility,
        cancellationCostBearer: decision.costBearer,
        cancellationReason: 'cost-itest',
        cancelledAt: new Date(),
      },
    });
  }

  /**
   * A refund as `RefundsService` writes it: a cancellation returns everything and is flagged. A
   * cancellation refund (`byOrganizer`, kept for the earlier cases) records its show's decision,
   * the organizer's own unless `decision` says otherwise.
   */
  async function refund(
    w: World,
    bookingId: string,
    amountMinor: number,
    opts: {
      platformFeeRefundedMinor?: number;
      organizerFeeReturnedMinor?: number;
      byOrganizer?: boolean;
      decision?: Decision | 'UNDECIDED';
      status?: 'COMPLETED' | 'PROCESSING' | 'REQUESTED';
    } = {},
  ) {
    if (opts.byOrganizer) await decideShow(bookingId, opts.decision ?? ORGANIZER_CANCELLED);
    return db!.refund.create({
      data: {
        bookingId,
        organizationId: w.orgA,
        amountMinor,
        platformFeeRefundedMinor: opts.platformFeeRefundedMinor ?? 0,
        organizerFeeReturnedMinor: opts.organizerFeeReturnedMinor ?? 0,
        sessionCancelled: opts.byOrganizer ?? false,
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
    costs = new CancellationCostService(
      db as never,
      payments as never,
      new AuditService(db as never),
      opsAlerts as never,
    );
    reports = new BusinessReportsService(db as never, {} as never, payouts);
    financeUserId = (
      await db.user.create({
        data: {
          email: `cost-finance-${stamp}@test.invalid`,
          fullName: 'Cost Finance',
          passwordHash: 'not-a-real-hash',
          roles: ['ADMIN'],
        },
      })
    ).id;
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
    alerts.length = 0;
  });

  afterAll(async () => {
    if (!db || !available) return;
    for (const world of worlds) await cleanWorld(db, world);
    await db.auditLog.deleteMany({ where: { actorUserId: { in: [financeUserId, memberUserId] } } });
    await db.user.deleteMany({ where: { id: { in: [financeUserId, memberUserId] } } });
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

  it('(a2) a fee recorded on the payment at capture carries its tax too, without asking the provider (#779)', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const lost = await sellWithFees(w, w.a1, 10_000);
    await db!.payment.update({
      where: { bookingId: lost.id },
      data: { processingFeeMinor: 236, processingFeeTaxMinor: 36 },
    });
    await refund(w, lost.id, 10_300, { platformFeeRefundedMinor: 300, byOrganizer: true });
    const askedBefore = asked.length;

    // Recorded straight from the payment: the fee and its tax, nothing left to ask.
    expect(await costs.sweep()).toMatchObject({ recorded: 1, charged: 0 });
    const [row] = await costRows(w);
    expect(row).toMatchObject({
      status: 'CHARGED',
      amountMinor: 236,
      providerTaxMinor: 36,
      source: 'payment_record',
    });
    expect(asked).toHaveLength(askedBefore);
  });

  it('(a3) a fee recorded on the payment after the cost was opened carries its tax too (#779)', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const lost = await sellWithFees(w, w.a1, 10_000);
    await refund(w, lost.id, 10_300, { platformFeeRefundedMinor: 300, byOrganizer: true });
    // The provider has no figure yet: the cost opens PENDING.
    fees.set(await paymentRef(lost.id), { kind: 'NOT_YET', reason: 'not settled yet' });
    expect(await costs.sweep()).toMatchObject({ recorded: 1, charged: 0 });
    // Then the payment's fee and tax are recorded (processing-fee-recorder), and it is due again.
    await db!.payment.update({
      where: { bookingId: lost.id },
      data: { processingFeeMinor: 236, processingFeeTaxMinor: 36 },
    });
    await db!.cancellationProcessingCost.updateMany({
      where: { bookingId: lost.id },
      data: { nextAttemptAt: null },
    });
    const askedBefore = asked.length;

    expect(await costs.sweep()).toMatchObject({ charged: 1 });
    const [row] = await costRows(w);
    expect(row).toMatchObject({
      status: 'CHARGED',
      amountMinor: 236,
      providerTaxMinor: 36,
      source: 'payment_record',
    });
    expect(asked).toHaveLength(askedBefore);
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

  it('(i) a cash sale never charges a provider cost, even on a stray flagged refund', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const cash = await sellWithFees(w, w.a1, 10_000, { paymentMethod: 'CASH' });
    await refund(w, cash.id, 10_000, { byOrganizer: true });
    await costs.sweep();
    expect(await costRows(w)).toHaveLength(0);
    expect(asked).toHaveLength(0);
  });

  it('(i2) every fee mode: a cancelled Rs 100 ticket nets the organizer exactly minus the actual fee', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const off = await cancelledDate(w.a1);
    /*
      Rs 100 ticket, Rs 7.10 platform fee (booking + payment), actual Razorpay fee Rs 2.36.
      What RefundsService writes for each on an organizer cancellation:
        CUSTOMER_PAYS:  buyer paid 107.10; back 107.10, 7.10 of it fees, organizer fee back 0
        ORGANIZER_PAYS: buyer paid 100.00; back 100.00, no fees, organizer fee back 7.10
        SHARED:         buyer paid 103.55; back 103.55, 3.55 fees, organizer fee back 3.55
      Before this fix ORGANIZER_PAYS netted -7.10 and SHARED -3.55 (the fee lost, the cost
      waived); CUSTOMER_PAYS -2.36. Now all three are -2.36.
    */
    const customer = await sellWithFees(w, w.a1, 10_000, { sessionId: off, buyerFeesMinor: 710 });
    const organizer = await sellWithFees(w, w.a1, 10_000, {
      sessionId: off,
      buyerFeesMinor: 0,
      organizerFeeMinor: 710,
    });
    const shared = await sellWithFees(w, w.a1, 10_000, {
      sessionId: off,
      buyerFeesMinor: 355,
      organizerFeeMinor: 355,
    });
    await refund(w, customer.id, 10_710, { platformFeeRefundedMinor: 710, byOrganizer: true });
    await refund(w, organizer.id, 10_000, { organizerFeeReturnedMinor: 710, byOrganizer: true });
    await refund(w, shared.id, 10_355, {
      platformFeeRefundedMinor: 355,
      organizerFeeReturnedMinor: 355,
      byOrganizer: true,
    });
    expect(await costs.sweep()).toMatchObject({ recorded: 3, charged: 3 });
    const rows = await costRows(w);
    // Charged in every mode, the actual fee, never waived.
    expect(
      rows.map((r: { status: string; amountMinor: number | null }) => [r.status, r.amountMinor]),
    ).toEqual([
      ['CHARGED', 236],
      ['CHARGED', 236],
      ['CHARGED', 236],
    ]);

    await payouts.generate(owner, w.orgA);
    const [payout] = await payoutRows(w);
    expectAllocationsExplain(payout);
    const net = (id: string) => payout.allocations.find((a) => a.bookingId === id)!;
    // Per booking: what was owed for the sale minus the organizer's share of its refund.
    expect(net(customer.id).allocatedNetMinor).toBe(10_000 - 10_236);
    expect(net(organizer.id).allocatedNetMinor).toBe(10_000 - 710 - (10_000 - 710 + 236));
    expect(net(shared.id).allocatedNetMinor).toBe(10_000 - 355 - (10_355 - 355 - 355 + 236));
    for (const b of [customer, organizer, shared]) {
      expect(net(b.id).allocatedNetMinor).toBe(-236);
    }
    expect(payout.netMinor).toBe(-708);

    // The Overview and the By organizer report say the same.
    const overview = (await analytics.organizer(owner, w.orgA)).revenue!.find(
      (r) => r.currency === 'INR',
    ) as unknown as Record<string, number>;
    expect(overview.netMinor).toBe(-708);
    const { organizers } = await reports.organizerRevenue(
      new Date(Date.now() - 86_400_000),
      new Date(Date.now() + 60_000),
    );
    const row = organizers.find((o) => o.organizationId === w.orgA)!;
    expect(row.netMinor).toBe(payout.netMinor);
    expect(row.cancellationProcessingMinor).toBe(708);
    expect(row.organizerFeeReturnedMinor).toBe(1_065);
  });

  it('(i3) a fee larger than the ticket still comes back whole: exactly minus the cost', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const off = await cancelledDate(w.a1);
    // Rs 4 ticket, ORGANIZER_PAYS with a Rs 5.18 fixed fee: the sale nets the organizer -Rs 1.18.
    const bk = await sellWithFees(w, w.a1, 400, {
      sessionId: off,
      buyerFeesMinor: 0,
      organizerFeeMinor: 518,
    });
    fees.set(await paymentRef(bk.id), {
      kind: 'KNOWN',
      feeMinor: 20,
      taxMinor: 3,
      currency: 'INR',
      source: 'razorpay_payment_fee',
    });
    await refund(w, bk.id, 400, { organizerFeeReturnedMinor: 518, byOrganizer: true });
    await costs.sweep();
    await sellWithFees(w, w.a1, 10_000);

    await payouts.generate(owner, w.orgA);
    const [payout] = await payoutRows(w);
    expectAllocationsExplain(payout);
    // Share = 400 - 518 + 20 = -98: a credit for the fee. Sale -118, minus -98 = -20 = -A.
    const a = payout.allocations.find((x) => x.bookingId === bk.id)!;
    expect(a.refundShareMinor).toBe(-98);
    expect(a.allocatedNetMinor).toBe(-20);
    expect(payout.netMinor).toBe(10_000 - 20);

    // Given once: the next run finds nothing outstanding on that booking.
    await payouts.markPaid(owner, payout.id);
    await sellWithFees(w, w.a2, 1_000);
    await tick();
    await payouts.generate(owner, w.orgA);
    const all = await payoutRows(w);
    expect(all).toHaveLength(2);
    expect(all[1].netMinor).toBe(1_000);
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
    // Backed off: after the second miss the next ask waits twice as long (20 minutes).
    expect(row.nextAttemptAt!.getTime()).toBe(
      t0.getTime() + RETRY_AFTER_MS + 1_000 + 2 * RETRY_AFTER_MS,
    );
    fees.delete(ref);
    await costs.resolvePending(50, new Date(t0.getTime() + 2 * RETRY_AFTER_MS + 2_000));
    expect(asked).toHaveLength(2);

    // The provider answers: charged, and the next payout takes it with the held booking.
    await costs.resolvePending(50, new Date(t0.getTime() + 3 * RETRY_AFTER_MS + 2_000));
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

  it('(l) a cost charged after a LEGACY payout already took its refund is still deducted, once', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const off = await cancelledDate(w.a1);
    const lost = await sellWithFees(w, w.a1, 10_000, { sessionId: off });
    await refund(w, lost.id, 10_300, { platformFeeRefundedMinor: 300, byOrganizer: true });
    await tick();
    // A payout from before allocations: a window up to now, covering the sale and its refund.
    await db!.payout.create({
      data: {
        organizationId: w.orgA,
        currency: 'INR',
        status: 'PAID',
        grossMinor: 10_000,
        refundMinor: 10_000,
        netMinor: 0,
        periodEnd: new Date(),
      },
    });
    await tick();
    // The cost is only known now: the refund is behind the legacy cursor for good.
    await costs.sweep();
    expect((await costRows(w))[0]).toMatchObject({ status: 'CHARGED', amountMinor: 236 });
    await sellWithFees(w, w.a2, 5_000);
    await tick();

    await payouts.generate(owner, w.orgA);
    const [, next, ...rest] = await payoutRows(w);
    expect(rest).toHaveLength(0);
    // 5 000 new sale - 236 late cost. The refund itself is not taken again.
    expect(next.netMinor).toBe(5_000 - 236);
    expect(next.allocations.find((a) => a.bookingId === lost.id)!.refundShareMinor).toBe(236);
    expectAllocationsExplain(next);

    // And not twice.
    await payouts.markPaid(owner, next.id);
    await sellWithFees(w, w.a2, 1_000);
    await tick();
    await payouts.generate(owner, w.orgA);
    const all = await payoutRows(w);
    expect(all).toHaveLength(3);
    expect(all[2].netMinor).toBe(1_000);
  });

  it('(m) report net equals the payout with a charged cost', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const off = await cancelledDate(w.a1);
    await sellWithFees(w, w.a1, 50_000);
    const lost = await sellWithFees(w, w.a1, 10_000, { sessionId: off });
    await refund(w, lost.id, 10_300, { platformFeeRefundedMinor: 300, byOrganizer: true });
    await costs.sweep();
    const from = new Date(Date.now() - 86_400_000);
    const to = new Date(Date.now() + 60_000);
    const { organizers } = await reports.organizerRevenue(from, to);
    const row = organizers.find((o) => o.organizationId === w.orgA)!;
    await payouts.generate(owner, w.orgA);
    const [payout] = await payoutRows(w);
    expect(payout.netMinor).toBe(49_764);
    expect(row.netMinor).toBe(payout.netMinor);
    expect(row.ticketRefundsMinor).toBe(payout.refundMinor);
    expect(row.cancellationProcessingMinor).toBe(236);
    // Day by day and the Refunds tab carry it too.
    const daily = await reports.dailyRevenue(from, to);
    expect(
      daily.byCurrency.find((c) => c.currency === 'INR')!.totals.cancellationProcessingMinor,
    ).toBeGreaterThanOrEqual(236);
    const tab = await reports.refunds(from, to);
    expect(
      tab.byCurrency.find((c) => c.currency === 'INR')!.totals.cancellationProcessingMinor,
    ).toBeGreaterThanOrEqual(236);
  });

  it('(n) PENDING over a day: one ops alert with the reason; finance settles it once, audited', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const off = await cancelledDate(w.a1);
    const lost = await sellWithFees(w, w.a1, 10_000, { sessionId: off });
    const ref = await paymentRef(lost.id);
    fees.set(ref, { kind: 'NOT_YET', reason: 'Razorpay has two captured payments on this order.' });
    await refund(w, lost.id, 10_300, { platformFeeRefundedMinor: 300, byOrganizer: true });
    const t0 = new Date();
    await costs.sweep({ now: t0 });
    let [row] = await costRows(w);
    expect(row.status).toBe('PENDING');

    // Not a day yet: no alert.
    expect(
      await costs.alertLongPending(new Date(t0.getTime() + PENDING_ALERT_AFTER_MS - 60_000)),
    ).toBe(0);
    // A day on: one alert naming the reason; a second pass does not repeat it.
    const later = new Date(row.createdAt.getTime() + PENDING_ALERT_AFTER_MS + 60_000);
    // Two workers racing: the claim lets exactly one of them alert.
    const raced = await Promise.all([costs.alertLongPending(later), costs.alertLongPending(later)]);
    expect(raced[0] + raced[1]).toBe(1);
    expect(await costs.alertLongPending(later)).toBe(0);
    const mine = alerts.filter((a) => a.key === row.id);
    expect(mine).toHaveLength(1);
    expect(mine[0].kind).toBe('CANCELLATION_COST_PENDING');
    expect(String(mine[0].facts.reason)).toContain('two captured payments');

    // A reason is required; a fee above the payment is refused.
    const actor = financeUserId;
    await expect(costs.waiveByHand(row.id, { reason: 'short' }, actor)).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      costs.enterFeeByHand(
        row.id,
        { amountMinor: 10_000_000, evidenceRef: 'pay_X', reason: 'read off the dashboard' },
        actor,
      ),
    ).rejects.toMatchObject({ status: 400 });

    // A finance person who is also a member of this organizer may not settle it: refused, audited.
    memberUserId = (
      await db!.user.create({
        data: {
          email: `cost-member-${stamp}@test.invalid`,
          fullName: 'Cost Member',
          passwordHash: 'not-a-real-hash',
          roles: ['ADMIN'],
        },
      })
    ).id;
    await db!.organizationMember.create({
      data: { organizationId: w.orgA, userId: memberUserId, role: 'ORGANIZER_OWNER' },
    });
    await expect(
      costs.waiveByHand(row.id, { reason: 'my own organization, waive it' }, memberUserId),
    ).rejects.toMatchObject({ status: 403 });
    expect((await costRows(w))[0].status).toBe('PENDING');
    expect(
      await db!.auditLog.count({
        where: { actorUserId: memberUserId, action: 'CANCELLATION_COST_RESOLVE_REFUSED' },
      }),
    ).toBe(1);

    // Entered from the dashboard: charged with its evidence, and audited.
    await costs.enterFeeByHand(
      row.id,
      {
        amountMinor: 240,
        evidenceRef: 'Razorpay pay_ABC fee 2.40',
        reason: 'Read the fee off the Razorpay dashboard',
      },
      actor,
    );
    [row] = await costRows(w);
    expect(row).toMatchObject({
      status: 'CHARGED',
      amountMinor: 240,
      source: 'entered_by_finance',
      evidenceRef: 'Razorpay pay_ABC fee 2.40',
      resolvedByUserId: actor,
    });
    const audit = await db!.auditLog.findMany({
      where: { entityType: 'CancellationProcessingCost', entityId: row.id },
    });
    expect(audit.map((a: { action: string }) => a.action).sort()).toEqual([
      'CANCELLATION_COST_ENTERED',
      'CANCELLATION_COST_RESOLVE_REFUSED',
    ]);

    // Never twice: a second settlement, either kind, is refused and changes nothing.
    await expect(
      costs.waiveByHand(row.id, { reason: 'changed my mind about it' }, actor),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      costs.enterFeeByHand(
        row.id,
        { amountMinor: 1, evidenceRef: 'pay_ABC again', reason: 'entering it a second time' },
        actor,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect((await costRows(w))[0].amountMinor).toBe(240);

    await payouts.generate(owner, w.orgA);
    const [payout] = await payoutRows(w);
    expect(payout.netMinor).toBe(-240);
  });

  it('(o) a waived cost charges the organizer nothing and releases the booking', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const off = await cancelledDate(w.a1);
    await sellWithFees(w, w.a1, 50_000);
    const lost = await sellWithFees(w, w.a1, 10_000, { sessionId: off });
    fees.set(await paymentRef(lost.id), { kind: 'NOT_YET', reason: 'Stripe has not settled yet.' });
    await refund(w, lost.id, 10_300, { platformFeeRefundedMinor: 300, byOrganizer: true });
    await costs.sweep();
    const [row] = await costRows(w);
    await costs.waiveByHand(
      row.id,
      { reason: 'Provider never stated it; platform absorbs' },
      financeUserId,
    );
    expect((await costRows(w))[0]).toMatchObject({
      status: 'ABSORBED',
      costBearer: 'PLATFORM',
      amountMinor: null,
    });
    await payouts.generate(owner, w.orgA);
    const [payout] = await payoutRows(w);
    expect(payout.netMinor).toBe(50_000 + 10_000 - 10_000);
  });
  /*
    The payout ledger lets ONE kind of negative outstanding through: a booking whose cancellation
    refund handed the organizer's own fee back (a fee larger than the ticket, case i3). Any other
    negative - here a chargeback taken off a payout and later won back - must never be paid back
    by the ledger: the guard in `settle` (`outstanding < 0 && !feeReturned.has(id)`). Remove it and
    the third generate below pays the organizer a Rs 70 credit this path must never pay.
  */
  it('(p) a negative outstanding with no organizer fee returned is never paid back (lost dispute later won)', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const bk = await sellWithFees(w, w.a1, 10_000, { buyerFeesMinor: 0 });
    const markAllPaid = () =>
      db!.payout.updateMany({
        where: { organizationId: w.orgA, status: { not: 'PAID' } },
        data: { status: 'PAID', paidAt: new Date() },
      });
    await payouts.generate(owner, w.orgA);
    await markAllPaid();
    const pay = await db!.payment.findUniqueOrThrow({ where: { bookingId: bk.id } });
    const dispute = await db!.dispute.create({
      data: {
        provider: 'razorpay',
        providerDisputeId: `disp-${stamp}-${seq}`,
        paymentId: pay.id,
        bookingId: bk.id,
        organizationId: w.orgA,
        amountMinor: 10_000,
        currency: 'INR',
        status: 'LOST',
      },
    });
    await payouts.generate(owner, w.orgA);
    await markAllPaid();
    expect((await payoutRows(w)).map((p) => p.netMinor)).toEqual([10_000, -10_000]);

    // Won on appeal, and the buyer later refunded Rs 30 of it: Rs 100 already deducted against
    // Rs 30 owed, an outstanding of -Rs 70 with no organizer fee returned. Not paid back here.
    await db!.dispute.update({ where: { id: dispute.id }, data: { status: 'WON' } });
    await refund(w, bk.id, 3_000);
    // A new Rs 500 sale funds the next payout, so only the ledger rule decides its figure.
    await sellWithFees(w, w.a2, 50_000, { buyerFeesMinor: 0 });
    await payouts.generate(owner, w.orgA);
    expect((await payoutRows(w)).map((p) => p.netMinor)).toEqual([10_000, -10_000, 50_000]);
  });
});
