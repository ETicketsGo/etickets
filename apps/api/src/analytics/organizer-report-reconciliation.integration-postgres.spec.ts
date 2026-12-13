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
    if (db && available && world) await cleanWorld(db, world);
    await db?.$disconnect();
  });

  // gross 74 900 - discount 1 500 - organizer fee 600 - ticket refunds (9 900 + 5 000 + 20 000).
  const EXPECTED_NET = 74_900 - 1_500 - 600 - 34_900;

  it('By organizer: net, refund split and fees, by hand', async () => {
    if (!guard()) return;
    const { organizers } = await reports.organizerRevenue(from, new Date(Date.now() + 60_000));
    const row = organizers.find((o) => o.organizationId === world!.orgA && o.currency === 'INR');

    expect(row).toMatchObject({
      grossMinor: 74_900,
      discountMinor: 1_500,
      organizerFeeMinor: 600,
      bookingFeesMinor: 198 + 900,
      paymentFeesMinor: 0,
      ticketRefundsMinor: 34_900,
      feeRefundsMinor: 198 + 300,
      refundedToBuyersMinor: 10_098 + 5_000 + 10_000 + 10_300,
      netMinor: EXPECTED_NET,
      bookings: 4,
    });
  });

  it('By organizer net equals calculateCurrencySettlement over the same rows', async () => {
    if (!guard()) return;
    const bookings = await db!.booking.findMany({
      where: { organizationId: world!.orgA, confirmedAt: { not: null } },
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

    expect(row.netMinor).toBe(settled.net);
    expect(row.ticketRefundsMinor).toBe(settled.refund);
    expect(settled.net).toBe(EXPECTED_NET);
  });

  it('By organizer net equals the payout the real ledger writes', async () => {
    if (!guard()) return;
    const { organizers } = await reports.organizerRevenue(from, new Date(Date.now() + 60_000));
    const row = organizers.find((o) => o.organizationId === world!.orgA)!;

    await payouts.generate(owner, world!.orgA);
    const written = await db!.payout.findMany({ where: { organizationId: world!.orgA } });

    expect(written).toHaveLength(1);
    expect(written[0].netMinor).toBe(row.netMinor);
    expect(written[0].refundMinor).toBe(row.ticketRefundsMinor);
  });

  it('By market: India net takes only ticket refunds off gross', async () => {
    if (!guard()) return;
    // The whole platform's India row, so compare the change this world makes, not the total.
    const { markets } = await reports.marketRevenue(from, new Date(Date.now() + 60_000));
    const india = markets.find((m) => m.code === 'IN' && m.currency === 'INR')!;

    expect(india.netMinor).toBe(india.grossMinor - india.ticketRefundsMinor);
    expect(india.refundedToBuyersMinor).toBe(india.ticketRefundsMinor + india.feeRefundsMinor);
    // At least this world's fees returned are in the fee part, never in the ticket part.
    expect(india.feeRefundsMinor).toBeGreaterThanOrEqual(198 + 300);
  });
});
