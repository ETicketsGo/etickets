import { BusinessReportsService } from './business-reports.service';
import { calculateCurrencySettlement } from '../payouts/currency-settlement.calculator';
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

/**
 * integration-real-postgres - the admin By organizer / By market reports equal what a payout settles.
 *
 * PROD showed The Chaos Club at gross Rs 99, refunds Rs 100.98, net -Rs 1.98: the report took the
 * whole cancellation refund (fees included) off ticket face value. This writes real bookings and
 * refunds - a cancellation that returned fees, a buyer-requested partial refund, two partial
 * refunds on one booking (one with fees), an organizer fee and a coupon discount - runs the real
 * report SQL, and checks its net against three things that must agree:
 *
 *   1. the figure worked out by hand, in paisa;
 *   2. `calculateCurrencySettlement` over the same rows read straight from the tables;
 *   3. the payout the real `PayoutsService.generate` writes for those bookings.
 *
 * Its own two-organization world, removed afterwards. Skips, never fabricates a pass, with no DB.
 */
describe('integration-real-postgres: organizer report net equals the payout settlement', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let reports: BusinessReportsService;
  let payouts: PayoutsService;
  let world: World | undefined;
  const owner = { id: 'pr1-report-itest-owner', roles: [] } as never;
  const from = new Date(Date.now() - 60 * 60 * 1000);

  const guard = () => {
    if (!available) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] test skipped - DB unavailable');
      return false;
    }
    return true;
  };

  async function saleWithFees(
    eventId: string,
    amounts: {
      subtotalMinor: number;
      bookingFeeMinor?: number;
      discountMinor?: number;
      organizerFeeMinor?: number;
    },
  ) {
    const b = await sell(db!, world!, world!.orgA, eventId, amounts, { payment: false });
    const fee = amounts.bookingFeeMinor ?? 0;
    const updated = await db!.booking.update({
      where: { id: b.id },
      data: {
        bookingFeeMinor: fee,
        totalMinor: amounts.subtotalMinor - (amounts.discountMinor ?? 0) + fee,
      },
    });
    await settledPayment(db!, updated);
    return updated;
  }

  async function refund(
    bookingId: string,
    amountMinor: number,
    platformFeeRefundedMinor: number,
    bookingStatus: 'REFUNDED' | 'PARTIALLY_REFUNDED',
  ) {
    await db!.refund.create({
      data: {
        bookingId,
        organizationId: world!.orgA,
        amountMinor,
        platformFeeRefundedMinor,
        status: 'COMPLETED',
        reason: 'pr1-report-itest',
      },
    });
    await db!.booking.update({ where: { id: bookingId }, data: { status: bookingStatus } });
  }

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - no DATABASE_URL');
      return;
    }
    db = newClient(url);
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - DB unavailable');
      return;
    }
    payouts = payoutsServiceFor(db);
    reports = new BusinessReportsService(db as never, {} as never, payouts);
    world = await makeWorld(db, `pr1rep-${Date.now()}`);

    const w = world;
    // The Chaos Club: Rs 99 + Rs 1.98 booking fee, cancelled, everything returned.
    const chaos = await saleWithFees(w.a1, { subtotalMinor: 9_900, bookingFeeMinor: 198 });
    await refund(chaos.id, 10_098, 198, 'REFUNDED');
    // Buyer-requested partial refund; the organizer bears a fee on this sale.
    const partial = await saleWithFees(w.a1, { subtotalMinor: 20_000, organizerFeeMinor: 600 });
    await refund(partial.id, 5_000, 0, 'PARTIALLY_REFUNDED');
    // Several tickets, two partial refunds: one ticket only, one ticket with its fee.
    const multi = await saleWithFees(w.a2, { subtotalMinor: 30_000, bookingFeeMinor: 900 });
    await refund(multi.id, 10_000, 0, 'PARTIALLY_REFUNDED');
    await refund(multi.id, 10_300, 300, 'PARTIALLY_REFUNDED');
    // A coupon sale, no refund.
    await saleWithFees(w.a2, { subtotalMinor: 15_000, discountMinor: 1_500 });
    // A coupon sale refunded in full: Rs 100 ticket, Rs 10 coupon, Rs 90 back. Nets to zero.
    const coupon = await saleWithFees(w.a2, { subtotalMinor: 10_000, discountMinor: 1_000 });
    await refund(coupon.id, 9_000, 0, 'REFUNDED');
    /*
      A refund asked for two days ago and completed now. Payouts date refunds by updatedAt, so
      this belongs to the range; dated by createdAt it fell outside it.
    */
    const late = await saleWithFees(w.a1, { subtotalMinor: 12_000 });
    await db.refund.create({
      data: {
        bookingId: late.id,
        organizationId: w.orgA,
        amountMinor: 12_000,
        status: 'COMPLETED',
        reason: 'pr1-report-itest',
        createdAt: new Date(Date.now() - 2 * 86_400_000),
      },
    });
    await db.booking.update({ where: { id: late.id }, data: { status: 'REFUNDED' } });
    /*
      A lost chargeback (QA: Rs 249 on 17 orgs). The payout ledger deducts it; the report must
      too, or report net and payout disagree by exactly the dispute.
    */
    const disputed = await sell(db, w, w.orgA, w.a2, { subtotalMinor: 24_900 });
    const payment = await db.payment.findFirstOrThrow({ where: { bookingId: disputed.id } });
    await db.dispute.create({
      data: {
        provider: 'razorpay',
        providerDisputeId: `disp_pr1_${Date.now()}`,
        paymentId: payment.id,
        organizationId: w.orgA,
        amountMinor: 24_900,
        currency: 'inr',
        status: 'LOST',
      },
    });
    // Cash at the counter: never paid out, so beside the figures. One kept, one handed back.
    const kept = await sell(db, w, w.orgA, w.a1, { subtotalMinor: 7_000 }, { payment: false });
    await db.booking.update({ where: { id: kept.id }, data: { paymentMethod: 'CASH' } });
    const returned = await sell(db, w, w.orgA, w.a1, { subtotalMinor: 4_000 }, { payment: false });
    await db.booking.update({
      where: { id: returned.id },
      data: { paymentMethod: 'CASH', status: 'CANCELLED', cashReturnedAt: new Date() },
    });
    // Another organization's sale and refund must not leak in.
    const other = await sell(db, w, w.orgB, w.b1, { subtotalMinor: 44_000 });
    await db.refund.create({
      data: {
        bookingId: other.id,
        organizationId: w.orgB,
        amountMinor: 44_000,
        status: 'COMPLETED',
        reason: 'pr1-report-itest',
      },
    });
  }, 120_000);

  afterAll(async () => {
    if (db && available && world) {
      await db.dispute.deleteMany({ where: { organizationId: world.orgA } });
      await cleanWorld(db, world);
    }
    await db?.$disconnect();
  });

  /*
    Online gross 96 900 (9 900 + 20 000 + 30 000 + 15 000 + 10 000 + 12 000), discounts 2 500,
    organizer fee 600, ticket refunds 55 900 (9 900 + 5 000 + 10 000 + 10 000 + 9 000 + 12 000).
  */
  // Plus the disputed 24 900 sale, all of it taken back as a lost chargeback.
  const EXPECTED_NET = 96_900 + 24_900 - 2_500 - 600 - 55_900 - 24_900;

  it('By organizer: net, refund split and fees, by hand', async () => {
    if (!guard()) return;
    const { organizers } = await reports.organizerRevenue(from, new Date(Date.now() + 60_000));
    const row = organizers.find((o) => o.organizationId === world!.orgA && o.currency === 'INR');

    expect(row).toMatchObject({
      grossMinor: 96_900 + 24_900,
      lostChargebacksMinor: 24_900,
      discountMinor: 2_500,
      organizerFeeMinor: 600,
      bookingFeesMinor: 198 + 900,
      paymentFeesMinor: 0,
      ticketRefundsMinor: 55_900,
      feesGivenBackMinor: 198 + 300,
      taxGivenBackMinor: 0,
      refundedToBuyersMinor: 10_098 + 5_000 + 10_000 + 10_300 + 9_000 + 12_000,
      netMinor: EXPECTED_NET,
      bookings: 7,
      cashCollectedMinor: 7_000,
      cashBookings: 1,
    });
  });

  it('By organizer net equals calculateCurrencySettlement over the same rows', async () => {
    if (!guard()) return;
    const bookings = await db!.booking.findMany({
      where: { organizationId: world!.orgA, confirmedAt: { not: null }, paymentMethod: 'ONLINE' },
    });
    const refunds = await db!.refund.findMany({
      where: { organizationId: world!.orgA, status: 'COMPLETED' },
      include: { booking: { select: { currency: true } } },
    });
    const [settled] = calculateCurrencySettlement({
      revenue: bookings,
      refunds: refunds.map((r: { booking: { currency: string } }) => ({
        ...r,
        currency: r.booking.currency,
      })),
    });
    const { organizers } = await reports.organizerRevenue(from, new Date(Date.now() + 60_000));
    const row = organizers.find((o) => o.organizationId === world!.orgA)!;

    // The calculator settles sales and refunds; the ledger then takes the lost chargeback.
    expect(row.netMinor).toBe(settled.net - row.lostChargebacksMinor);
    expect(row.ticketRefundsMinor).toBe(settled.refund);
    expect(settled.net - 24_900).toBe(EXPECTED_NET);
  });

  it('By organizer net equals the payout the real ledger writes', async () => {
    if (!guard()) return;
    const { organizers } = await reports.organizerRevenue(from, new Date(Date.now() + 60_000));
    const row = organizers.find((o) => o.organizationId === world!.orgA)!;

    await payouts.generate(owner, world!.orgA);
    const written = await db!.payout.findMany({ where: { organizationId: world!.orgA } });

    expect(written).toHaveLength(1);
    expect(written[0].netMinor).toBe(row.netMinor);
    // The ledger books the lost chargeback as a deduction alongside the refunds.
    expect(written[0].refundMinor).toBe(row.ticketRefundsMinor + row.lostChargebacksMinor);
  });

  it('By market: India net takes only ticket refunds off gross', async () => {
    if (!guard()) return;
    // The whole platform's India row, so compare the change this world makes, not the total.
    const { markets } = await reports.marketRevenue(from, new Date(Date.now() + 60_000));
    const india = markets.find((m) => m.code === 'IN' && m.currency === 'INR')!;

    // The organizer fee an organizer cancellation hands back is taken off too (zero without one).
    expect(india.netMinor).toBe(
      india.grossMinor -
        india.discountMinor -
        india.ticketRefundsMinor -
        india.organizerFeeReturnedMinor -
        india.lostChargebacksMinor,
    );
    expect(india.lostChargebacksMinor).toBeGreaterThanOrEqual(24_900);
    // Ticket refunds carry the organizer's processing cost on a cancellation and leave out the
    // organizer fee handed back; neither is money returned to buyers.
    expect(india.refundedToBuyersMinor).toBe(
      india.ticketRefundsMinor -
        india.cancellationProcessingMinor +
        india.organizerFeeReturnedMinor +
        india.feesGivenBackMinor +
        india.taxGivenBackMinor,
    );
    // At least this world's fees returned are in the fee part, never in the ticket part.
    expect(india.feesGivenBackMinor).toBeGreaterThanOrEqual(198 + 300);
    expect(india.cashCollectedMinor).toBeGreaterThanOrEqual(7_000);
  });
});
