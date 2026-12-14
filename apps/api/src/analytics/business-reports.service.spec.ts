import 'reflect-metadata';
import { Role } from '@eticketsgo/shared-types';
import { BusinessReportsService, resolveRange, toCsv } from './business-reports.service';
import { AdminBusinessReportsController } from './business-reports.controller';
import { ROLES_KEY } from '../common/decorators';

const FROM = new Date('2026-07-01T00:00:00.000Z');
const TO = new Date('2026-07-31T23:59:59.999Z');
const LOST_IN = new Date('2026-07-10T00:00:00.000Z');

function makeService(
  overrides: {
    prisma?: Record<string, unknown>;
    analytics?: Record<string, unknown>;
    payouts?: Record<string, unknown>;
  } = {},
) {
  const prisma = {
    booking: {
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
    },
    refund: { groupBy: jest.fn().mockResolvedValue([]) },
    dispute: { findMany: jest.fn().mockResolvedValue([]) },
    organization: { findMany: jest.fn().mockResolvedValue([]) },
    event: { findMany: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockResolvedValue([]),
    ...(overrides.prisma ?? {}),
  };
  const analytics = {
    // RevenueMetrics shape from AnalyticsService.revenue
    revenue: jest.fn().mockResolvedValue({
      grossMinor: 100000,
      bookingFeesMinor: 5000,
      paymentFeesMinor: 2000,
      organizerFeesMinor: 3000,
      discountMinor: 0,
      netMinor: 97000,
      confirmedBookings: 10,
    }),
    revenueByCurrency: jest.fn().mockResolvedValue([
      {
        currency: 'INR',
        grossMinor: 100000,
        bookingFeesMinor: 5000,
        paymentFeesMinor: 2000,
        organizerFeesMinor: 3000,
        discountMinor: 0,
        netMinor: 97000,
        confirmedBookings: 10,
      },
    ]),
    refundStats: jest.fn().mockResolvedValue({ count: 2, amountMinor: 8000 }),
    refundStatsByCurrency: jest
      .fn()
      .mockResolvedValue([{ currency: 'INR', count: 2, amountMinor: 8000 }]),
    repeatCustomers: jest
      .fn()
      .mockResolvedValue({ totalCustomers: 3, repeatCustomers: 2, rate: 67 }),
    ...(overrides.analytics ?? {}),
  };
  const payouts = {
    adminList: jest.fn().mockResolvedValue([]),
    ...(overrides.payouts ?? {}),
  };
  return {
    prisma,
    analytics,
    payouts,
    service: new BusinessReportsService(prisma as never, analytics as never, payouts as never),
  };
}

describe('resolveRange', () => {
  it('defaults to a 30-day window ending now when no params given', () => {
    const { from, to } = resolveRange();
    const days = Math.round((to.getTime() - from.getTime()) / 86_400_000);
    expect(days).toBe(30);
  });
  it('widens date-only strings to cover the whole day', () => {
    const { from, to } = resolveRange('2026-07-01', '2026-07-01');
    expect(from.toISOString()).toBe('2026-07-01T00:00:00.000Z');
    expect(to.toISOString()).toBe('2026-07-01T23:59:59.999Z');
  });
});

describe('BusinessReportsService.dailyRevenue', () => {
  it('merges grouped gross + refund days into one sorted series; totals are the series summed', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([
            {
              day: new Date('2026-07-01'),
              currency: 'INR',
              gross: 60000n,
              bookingfee: 3000n,
              paymentfee: 1000n,
              bookings: 6n,
            },
            {
              day: new Date('2026-07-02'),
              currency: 'INR',
              gross: 40000n,
              bookingfee: 2000n,
              paymentfee: 1000n,
              bookings: 4n,
            },
          ])
          .mockResolvedValueOnce([
            // Two buyer-requested refunds of Rs 40, no fees returned.
            {
              day: new Date('2026-07-02'),
              currency: 'INR',
              amount: 4000n,
              taxadded: 0n,
              feesreturned: 0n,
              refunds: 2n,
            },
          ]),
      },
    });

    const r = await service.dailyRevenue(FROM, TO);

    expect(r.byCurrency).toHaveLength(1);
    const inr = r.byCurrency[0];
    expect(inr.currency).toBe('INR');
    expect(inr.series).toHaveLength(2);
    expect(inr.series[0]).toEqual({
      day: '2026-07-01',
      grossMinor: 60000,
      bookingFeesMinor: 3000,
      paymentFeesMinor: 1000,
      cancellationProcessingMinor: 0,
      organizerFeeReturnedMinor: 0,
      ticketRefundsMinor: 0,
      discountMinor: 0,
      organizerFeeMinor: 0,
      feesGivenBackMinor: 0,
      taxGivenBackMinor: 0,
      cashCollectedMinor: 0,
      cashBookings: 0,
      refundedToBuyersMinor: 0,
      lostChargebacksMinor: 0,
      netMinor: 60000,
      bookings: 6,
    });
    expect(inr.series[1]).toEqual({
      day: '2026-07-02',
      grossMinor: 40000,
      bookingFeesMinor: 2000,
      paymentFeesMinor: 1000,
      cancellationProcessingMinor: 0,
      organizerFeeReturnedMinor: 0,
      ticketRefundsMinor: 8000,
      discountMinor: 0,
      organizerFeeMinor: 0,
      feesGivenBackMinor: 0,
      taxGivenBackMinor: 0,
      cashCollectedMinor: 0,
      cashBookings: 0,
      refundedToBuyersMinor: 8000,
      lostChargebacksMinor: 0,
      netMinor: 32000,
      bookings: 4,
    });
    expect(inr.totals).toEqual({
      grossMinor: 100000,
      bookingFeesMinor: 5000,
      paymentFeesMinor: 2000,
      cancellationProcessingMinor: 0,
      organizerFeeReturnedMinor: 0,
      ticketRefundsMinor: 8000,
      discountMinor: 0,
      organizerFeeMinor: 0,
      feesGivenBackMinor: 0,
      taxGivenBackMinor: 0,
      cashCollectedMinor: 0,
      cashBookings: 0,
      refundedToBuyersMinor: 8000,
      lostChargebacksMinor: 0,
      netMinor: 92000,
      bookings: 10,
    });
  });

  /*
    PROD, The Chaos Club: Rs 99 sold with Rs 1.98 of fees on top, then the show was cancelled and
    the buyer got Rs 100.98 back. Net read -Rs 1.98: the fees came off a gross they were never in.
  */
  it('takes only the ticket part of a cancellation refund off net (Chaos Club case)', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([
            {
              day: new Date('2026-07-01'),
              currency: 'INR',
              gross: 9900n,
              bookingfee: 198n,
              paymentfee: 0n,
              bookings: 1n,
            },
          ])
          .mockResolvedValueOnce([
            {
              day: new Date('2026-07-03'),
              currency: 'INR',
              amount: 10098n,
              taxadded: 0n,
              feesreturned: 198n,
              refunds: 1n,
            },
          ]),
      },
    });

    const { totals } = (await service.dailyRevenue(FROM, TO)).byCurrency[0];

    expect(totals).toMatchObject({
      grossMinor: 9900,
      bookingFeesMinor: 198,
      ticketRefundsMinor: 9900,
      feesGivenBackMinor: 198,
      taxGivenBackMinor: 0,
      refundedToBuyersMinor: 10098,
      netMinor: 0,
    });
  });

  it('still reports a currency whose only activity in the range is a refund', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              day: new Date('2026-07-03'),
              currency: 'USD',
              amount: 1500n,
              taxadded: 100n,
              feesreturned: 0n,
              refunds: 1n,
            },
          ]),
      },
    });

    const r = await service.dailyRevenue(FROM, TO);

    expect(
      r.byCurrency.map((c) => [c.currency, c.totals.ticketRefundsMinor, c.totals.netMinor]),
    ).toEqual([['USD', 1400, -1400]]);
  });
  /*
    Gross is the ticket price before the coupon; a refund returns what was paid after it. Without
    the discount in net, a fully refunded Rs 1,000 ticket with a Rs 100 coupon showed +Rs 100.
  */
  it('takes coupon discounts off net', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([
            {
              day: new Date('2026-07-01'),
              currency: 'INR',
              gross: 100000n,
              discount: 10000n,
              bookings: 1n,
            },
          ])
          .mockResolvedValueOnce([
            {
              day: new Date('2026-07-02'),
              currency: 'INR',
              amount: 90000n,
              taxadded: 0n,
              feesreturned: 0n,
              refunds: 1n,
            },
          ]),
      },
    });

    const { totals } = (await service.dailyRevenue(FROM, TO)).byCurrency[0];

    expect(totals).toMatchObject({
      grossMinor: 100000,
      discountMinor: 10000,
      ticketRefundsMinor: 90000,
      netMinor: 0,
    });
  });

  /*
    Payouts settle ONLINE bookings only. Cash taken at the counter or venue is reported beside
    the online figures and never inside gross, fees or net.
  */
  it('keeps cash collected at the venue out of gross and net', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([
            {
              day: new Date('2026-07-01'),
              currency: 'INR',
              gross: 50000n,
              bookings: 2n,
              cash: 30000n,
              cashbookings: 3n,
            },
          ])
          .mockResolvedValueOnce([]),
      },
    });

    const { totals } = (await service.dailyRevenue(FROM, TO)).byCurrency[0];

    expect(totals).toMatchObject({
      grossMinor: 50000,
      netMinor: 50000,
      bookings: 2,
      cashCollectedMinor: 30000,
      cashBookings: 3,
    });
  });

  it('splits what a refund gave back beyond the ticket into fees and added tax', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([
            {
              day: new Date('2026-07-01'),
              currency: 'USD',
              gross: 10000n,
              bookingfee: 300n,
              bookings: 1n,
            },
          ])
          .mockResolvedValueOnce([
            {
              day: new Date('2026-07-02'),
              currency: 'USD',
              amount: 11125n,
              taxadded: 825n,
              feesreturned: 300n,
              refunds: 1n,
            },
          ]),
      },
    });

    const { totals } = (await service.dailyRevenue(FROM, TO)).byCurrency[0];

    expect(totals).toMatchObject({
      ticketRefundsMinor: 10000,
      feesGivenBackMinor: 300,
      taxGivenBackMinor: 825,
      refundedToBuyersMinor: 11125,
      netMinor: 0,
    });
  });

  /*
    The same population and date basis as the payout ledger's refund windows: completed refunds
    of ONLINE bookings, dated by updatedAt (Refund has no completed-at column). Sales: confirmed
    bookings, less cash cancelled with the cash handed back.
  */
  it('reads refunds and sales on the payout ledger basis', async () => {
    const { service, prisma } = makeService();
    await service.dailyRevenue(FROM, TO);
    const sql = (call: number) =>
      (prisma.$queryRaw as jest.Mock).mock.calls[call][0].join('?') +
      (prisma.$queryRaw as jest.Mock).mock.calls[call]
        .slice(1)
        .map((v: unknown) =>
          v && typeof v === 'object' && 'strings' in v
            ? (v as { strings: string[] }).strings.join('?')
            : '',
        )
        .join(' ');
    const [sales, refunds] = [sql(0), sql(1)];
    expect(refunds).toMatch(/r\."updatedAt" >= /);
    expect(refunds).not.toMatch(/r\."createdAt"/);
    expect(refunds).toMatch(/b\."paymentMethod" = 'ONLINE'/);
    expect(sales).toMatch(/FILTER \(WHERE b\."paymentMethod" = 'ONLINE'\)/);
    expect(sales).toMatch(/b\."cashReturnedAt" IS NOT NULL/);
  });
});

/** A `$queryRaw` that answers the organizer report's two queries by what they read. */
function organizerRaw(sales: unknown[], refunds: unknown[] = []) {
  return jest.fn((strings: TemplateStringsArray) =>
    Promise.resolve(strings.join('?').includes('FROM "Refund"') ? refunds : sales),
  );
}

describe('BusinessReportsService.organizerRevenue', () => {
  it('composes per-org gross/net/refunds sorted by gross desc (net mirrors payout math)', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: organizerRaw(
          [
            {
              organizationid: 'o2',
              currency: 'INR',
              gross: 50000n,
              organizerfee: 1000n,
              bookingfee: 2000n,
              paymentfee: 1000n,
              bookings: 5n,
            },
            {
              organizationid: 'o1',
              currency: 'INR',
              gross: 100000n,
              organizerfee: 3000n,
              bookingfee: 5000n,
              paymentfee: 2000n,
              bookings: 10n,
            },
          ],
          [
            {
              organizationid: 'o1',
              currency: 'INR',
              amount: 8000n,
              taxadded: 0n,
              feesreturned: 0n,
              refunds: 1n,
            },
          ],
        ),
        organization: {
          findMany: jest.fn().mockResolvedValue([
            { id: 'o1', name: 'Alpha', contactEmail: 'alpha@example.com' },
            { id: 'o2', name: 'Beta', contactEmail: null },
          ]),
        },
      },
    });

    const r = await service.organizerRevenue(FROM, TO);
    expect(r.organizers.map((o) => o.organizationId)).toEqual(['o1', 'o2']);
    expect(r.organizers[0]).toEqual({
      organizationId: 'o1',
      organizationName: 'Alpha',
      organizationContactEmail: 'alpha@example.com',
      currency: 'INR',
      grossMinor: 100000,
      discountMinor: 0,
      organizerFeeMinor: 3000,
      bookingFeesMinor: 5000,
      paymentFeesMinor: 2000,
      cancellationProcessingMinor: 0,
      organizerFeeReturnedMinor: 0,
      ticketRefundsMinor: 8000,
      feesGivenBackMinor: 0,
      taxGivenBackMinor: 0,
      refundedToBuyersMinor: 8000,
      lostChargebacksMinor: 0,
      netMinor: 89000, // 100000 - 3000 organizer fee - 8000 refunds
      bookings: 10,
      cashCollectedMinor: 0,
      cashBookings: 0,
    });
    expect(r.organizers[1].netMinor).toBe(49000); // 50000 - 1000 - 0
  });

  /*
    The payout ledger deducts lost chargebacks (organizerShareOfLostDispute); the report did not,
    so for the QA orgs with a lost Rs 249 dispute report net and payout disagreed.
  */
  it('takes lost chargebacks off net, capped at the sale left after refunds, as a payout does', async () => {
    const lostBooking = (id: string, refunds: { amountMinor: number }[]) => ({
      id,
      organizationId: 'o1',
      currency: 'INR',
      confirmedAt: new Date('2026-07-03'),
      subtotalMinor: 10000,
      discountMinor: 0,
      organizerFeeMinor: 0,
      event: { venue: { country: 'India' } },
      refunds: refunds.map((r) => ({ ...r, taxAddedMinor: 0, platformFeeRefundedMinor: 0 })),
    });
    const { service } = makeService({
      prisma: {
        $queryRaw: organizerRaw(
          [{ organizationid: 'o1', currency: 'INR', gross: 20000n, bookings: 2n }],
          [
            {
              organizationid: 'o1',
              currency: 'INR',
              amount: 9000n,
              taxadded: 0n,
              feesreturned: 0n,
              refunds: 1n,
            },
          ],
        ),
        dispute: {
          findMany: jest.fn().mockResolvedValue([
            {
              amountMinor: 2490,
              bookingId: 'b1',
              payment: null,
              resolvedAt: LOST_IN,
              updatedAt: LOST_IN,
            },
            {
              amountMinor: 2490,
              bookingId: null,
              payment: { bookingId: 'b2' },
              resolvedAt: null,
              updatedAt: LOST_IN,
            },
          ]),
        },
        booking: {
          findMany: jest
            .fn()
            .mockResolvedValue([lostBooking('b1', []), lostBooking('b2', [{ amountMinor: 9000 }])]),
        },
        organization: { findMany: jest.fn().mockResolvedValue([]) },
      },
    });
    const [row] = (await service.organizerRevenue(FROM, TO)).organizers;
    // b1: the whole 2 490. b2: only the 1 000 left after its 9 000 refund.
    expect(row.lostChargebacksMinor).toBe(3490);
    expect(row.netMinor).toBe(20000 - 9000 - 3490);
  });

  /*
    A dispute is counted in the period it was LOST, not with the sale: the ledger takes it once,
    whenever it is lost, so dating it with the sale would rewrite a closed period. The cap is per
    booking, so a range gets cap(lost by its end) - cap(lost before its start).
  */
  it('dates lost chargebacks by when they were lost, and splits the cap across periods', async () => {
    const booking = {
      id: 'b1',
      organizationId: 'o1',
      currency: 'INR',
      subtotalMinor: 10000,
      discountMinor: 0,
      organizerFeeMinor: 0,
      event: { venue: { country: 'India' } },
      // Rs 70 refunded: Rs 30 of the sale is left for chargebacks to take.
      refunds: [{ amountMinor: 7000, taxAddedMinor: 0, platformFeeRefundedMinor: 0 }],
    };
    const before = new Date(FROM.getTime() - 86_400_000);
    const after = new Date(TO.getTime() + 86_400_000);
    const bookingFind = jest.fn().mockResolvedValue([booking]);
    const { service } = makeService({
      prisma: {
        $queryRaw: organizerRaw(
          [{ organizationid: 'o1', currency: 'INR', gross: 0n, bookings: 0n }],
          [],
        ),
        dispute: {
          findMany: jest.fn().mockResolvedValue([
            // Rs 20 lost before the range: already counted in an earlier period.
            {
              amountMinor: 2000,
              bookingId: 'b1',
              payment: null,
              resolvedAt: before,
              updatedAt: before,
            },
            // Rs 20 lost in the range: only Rs 10 of the cap is left.
            {
              amountMinor: 2000,
              bookingId: 'b1',
              payment: null,
              resolvedAt: LOST_IN,
              updatedAt: LOST_IN,
            },
            // Lost after the range: belongs to a later period.
            {
              amountMinor: 2000,
              bookingId: 'b1',
              payment: null,
              resolvedAt: after,
              updatedAt: after,
            },
          ]),
        },
        booking: { findMany: bookingFind },
        organization: { findMany: jest.fn().mockResolvedValue([]) },
      },
    });
    const [row] = (await service.organizerRevenue(FROM, TO)).organizers;
    expect(row.lostChargebacksMinor).toBe(1000);
    // Found by the dispute's date, not the sale's.
    expect(bookingFind.mock.calls.at(-1)[0].where).not.toHaveProperty('confirmedAt');
  });

  it('leaves a dispute lost after the range out of it, even when the cap has room', async () => {
    const after = new Date(TO.getTime() + 86_400_000);
    const { service } = makeService({
      prisma: {
        $queryRaw: organizerRaw(
          [{ organizationid: 'o1', currency: 'INR', gross: 0n, bookings: 0n }],
          [],
        ),
        dispute: {
          findMany: jest.fn().mockResolvedValue([
            {
              amountMinor: 2000,
              bookingId: 'b1',
              payment: null,
              resolvedAt: LOST_IN,
              updatedAt: LOST_IN,
            },
            {
              amountMinor: 2000,
              bookingId: 'b1',
              payment: null,
              resolvedAt: after,
              updatedAt: after,
            },
          ]),
        },
        booking: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'b1',
              organizationId: 'o1',
              currency: 'INR',
              subtotalMinor: 10000,
              discountMinor: 0,
              organizerFeeMinor: 0,
              event: { venue: { country: 'India' } },
              refunds: [],
            },
          ]),
        },
        organization: { findMany: jest.fn().mockResolvedValue([]) },
      },
    });
    const [row] = (await service.organizerRevenue(FROM, TO)).organizers;
    expect(row.lostChargebacksMinor).toBe(2000);
  });

  it('keeps cash collected at the venue out of the organizer net', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: organizerRaw([
          {
            organizationid: 'o1',
            currency: 'INR',
            gross: 20000n,
            bookings: 1n,
            cash: 45000n,
            cashbookings: 3n,
          },
        ]),
        organization: { findMany: jest.fn().mockResolvedValue([]) },
      },
    });
    const [row] = (await service.organizerRevenue(FROM, TO)).organizers;
    expect(row).toMatchObject({
      grossMinor: 20000,
      netMinor: 20000,
      cashCollectedMinor: 45000,
      cashBookings: 3,
    });
  });

  it('applies a top-N limit', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: organizerRaw([
          { organizationid: 'o1', currency: 'INR', gross: 100n, bookings: 1n },
          { organizationid: 'o2', currency: 'INR', gross: 50n, bookings: 1n },
        ]),
      },
    });
    const r = await service.organizerRevenue(FROM, TO, 1);
    expect(r.organizers).toHaveLength(1);
  });

  /*
    The limit is per currency, not across the table.

    A global top-5 on a mixed-currency platform is a ranking of two incomparable units: the
    largest dollar seller loses to a mid-sized Indian one because 100000 paise is a bigger
    integer than 2000 cents. Per currency, "top 5" means something in each market.
  */
  it('applies the top-N limit within each currency, not across them', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: organizerRaw([
          { organizationid: 'in1', currency: 'INR', gross: 100000n, bookings: 9n },
          { organizationid: 'in2', currency: 'INR', gross: 90000n, bookings: 8n },
          { organizationid: 'us1', currency: 'USD', gross: 2000n, bookings: 1n },
        ]),
      },
    });
    const r = await service.organizerRevenue(FROM, TO, 1);
    // One per currency — the US seller is not squeezed out by a larger integer in paise.
    expect(r.organizers.map((o) => [o.currency, o.organizationId])).toEqual([
      ['INR', 'in1'],
      ['USD', 'us1'],
    ]);
  });
});

describe('BusinessReportsService.settlement', () => {
  it('folds PayoutsService.adminList into outstanding vs paid per org (no payout math duplicated)', async () => {
    const { service, payouts } = makeService({
      payouts: {
        adminList: jest.fn().mockResolvedValue([
          {
            organizationId: 'o1',
            organization: { name: 'Alpha' },
            currency: 'INR',
            netMinor: 50000,
            status: 'PAID',
          },
          {
            organizationId: 'o1',
            organization: { name: 'Alpha' },
            currency: 'INR',
            netMinor: 20000,
            status: 'PENDING',
          },
          {
            organizationId: 'o2',
            organization: { name: 'Beta' },
            currency: 'INR',
            netMinor: 10000,
            status: 'SCHEDULED',
          },
        ]),
      },
    });

    const r = await service.settlement();
    expect(payouts.adminList).toHaveBeenCalledTimes(1);
    expect(r.byCurrency).toHaveLength(1);
    const inr = r.byCurrency[0];
    expect(inr.totals).toEqual({ outstandingMinor: 30000, paidMinor: 50000, payoutCount: 3 });
    // Sorted by outstanding desc → o1 (20000) before o2 (10000).
    expect(inr.byOrg[0]).toEqual({
      organizationId: 'o1',
      organizationName: 'Alpha',
      currency: 'INR',
      outstandingMinor: 20000,
      paidMinor: 50000,
      outstandingCount: 1,
      paidCount: 1,
    });
  });

  /*
    Payouts are one per currency, but this report added every payout into one outstanding
    figure and the page printed it as rupees: a $200 payout was owed as ₹2.
  */
  it('never adds a dollar payout to a rupee one', async () => {
    const { service } = makeService({
      payouts: {
        adminList: jest.fn().mockResolvedValue([
          {
            organizationId: 'o1',
            organization: { name: 'Alpha' },
            currency: 'INR',
            netMinor: 50_000,
            status: 'PENDING',
          },
          {
            organizationId: 'o1',
            organization: { name: 'Alpha' },
            currency: 'USD',
            netMinor: 20_000,
            status: 'PENDING',
          },
        ]),
      },
    });
    const r = await service.settlement();
    expect(r.byCurrency.map((c) => [c.currency, c.totals.outstandingMinor])).toEqual([
      ['INR', 50_000],
      ['USD', 20_000],
    ]);
  });
});

describe('BusinessReportsService.refunds', () => {
  it('returns totals, by-status groups and a by-day series, per currency', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          // by status, per currency
          .mockResolvedValueOnce([
            { currency: 'INR', status: 'COMPLETED', count: 2n, amount: 8000n },
            { currency: 'INR', status: 'REQUESTED', count: 1n, amount: 5000n },
            { currency: 'USD', status: 'REQUESTED', count: 1n, amount: 700n },
          ])
          // completed by day, per currency
          .mockResolvedValueOnce([
            { day: new Date('2026-07-02'), currency: 'INR', count: 2n, amount: 8000n },
          ]),
      },
    });
    const r = await service.refunds(FROM, TO);
    const inr = r.byCurrency.find((c) => c.currency === 'INR')!;
    expect(inr.totals).toEqual({ count: 2, amountMinor: 8000, cancellationProcessingMinor: 0 });
    expect(inr.byStatus).toHaveLength(2);
    expect(inr.byDay).toEqual([{ day: '2026-07-02', count: 2, amountMinor: 8000 }]);
    // The dollar request is its own block — not 5700 of something under REQUESTED.
    const usd = r.byCurrency.find((c) => c.currency === 'USD')!;
    expect(usd.totals).toEqual({ count: 0, amountMinor: 0, cancellationProcessingMinor: 0 });
    expect(usd.byStatus).toEqual([{ status: 'REQUESTED', count: 1, amountMinor: 700 }]);
  });
});

describe('BusinessReportsService.refunds basis', () => {
  /*
    "Returned to buyers" must equal Day by day's "Total refunded to buyers" for the same range:
    completed refunds of ONLINE bookings dated by updatedAt, the payout ledger's basis. It was
    the shared aggregate dated by createdAt, so a refund asked for last month and completed this
    month landed in different periods on the two tabs.
  */
  it('reads completed refunds on the same basis as Day by day', async () => {
    const { service, prisma, analytics } = makeService();
    await service.refunds(FROM, TO);
    expect(analytics.refundStatsByCurrency).not.toHaveBeenCalled();
    const call = (prisma.$queryRaw as jest.Mock).mock.calls[1];
    const sql =
      call[0].join('?') +
      call
        .slice(1)
        .map((v: unknown) =>
          v && typeof v === 'object' && 'strings' in v
            ? (v as { strings: string[] }).strings.join('?')
            : '',
        )
        .join(' ');
    expect(sql).toMatch(/date_trunc\('day', r\."updatedAt"\)/);
    expect(sql).toMatch(/r\."updatedAt" >= /);
    expect(sql).toMatch(/b\."paymentMethod" = 'ONLINE'/);
    expect(sql).not.toMatch(/r\."createdAt"/);
  });

  it('totals are the completed series summed', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            { day: new Date('2026-07-02'), currency: 'INR', count: 1n, amount: 10098n },
            { day: new Date('2026-07-05'), currency: 'INR', count: 2n, amount: 3000n },
          ]),
      },
    });
    const [inr] = (await service.refunds(FROM, TO)).byCurrency;
    expect(inr.totals).toEqual({ count: 3, amountMinor: 13098, cancellationProcessingMinor: 0 });
  });
});

describe('BusinessReportsService.platformFees', () => {
  it('reports fees over the range and a daily series', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([
            {
              day: new Date('2026-07-01'),
              currency: 'INR',
              gross: 60000n,
              bookingfee: 3000n,
              paymentfee: 1000n,
              bookings: 6n,
            },
          ])
          .mockResolvedValueOnce([])
          // The processing split (processing-fee-split.ts): 5 captured payments, 3 with a cost.
          .mockResolvedValueOnce([
            {
              currency: 'INR',
              payments: 5n,
              collected: 1000n,
              known: 3n,
              unknown: 2n,
              cost: 590n,
              collectedknown: 600n,
            },
          ]),
      },
    });
    const r = await service.platformFees(FROM, TO);
    // Four figures, never mixed: collected, recorded provider cost, unknown count, difference
    // over the known payments only (600 - 590), never an estimate for the unknown two.
    expect(r.byCurrency[0].processing).toEqual({
      currency: 'INR',
      payments: 5,
      processingFeesMinor: 1000,
      processingFeesReturnedMinor: 0,
      knownCostPayments: 3,
      unknownCostPayments: 2,
      providerCostMinor: 590,
      processingFeesOnKnownMinor: 600,
      differenceMinor: 10,
      providerTaxMinor: 0,
      providerTaxKnownPayments: 0,
      internationalPayments: 0,
      internationalExtraMinor: 0,
      byMethod: [],
    });
    // Booking fee and payment processing are two figures: processing is never platform income.
    expect(r.byCurrency[0].totals).toEqual({
      bookingFeesMinor: 3000,
      paymentFeesMinor: 1000,
      organizerFeeMinor: 0,
      feesGivenBackMinor: 0,
    });
    expect(r.byCurrency[0].series).toEqual([
      { day: '2026-07-01', bookingFeesMinor: 3000, paymentFeesMinor: 1000 },
    ]);
  });
});

describe('BusinessReportsService.tax', () => {
  /*
    This report used to hardcode `taxModelled: false` and zero, then summed each booking's tax
    lines by confirmation date, which never saw a refund or a cancelled cash sale. It now reads
    the issued documents: tax charged on the sale documents minus tax given back on the credit
    notes, each in the period it was issued. `taxModelled` answers a different question:
    whether any rule is configured at all.
  */
  type LineRow = {
    currency?: string;
    credit?: boolean;
    month?: string;
    country?: string | null;
    region?: string | null;
    label: string;
    rate: number;
    base: number;
    amount: number;
  };
  const taxPrisma = (
    lines: LineRow[],
    activeRules: number,
    documents: { currency?: string; credit: boolean; documents: number }[] = [],
  ) => ({
    // Answer by the SQL asked, not by call order: the two queries run in parallel.
    $queryRaw: jest.fn((strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('jsonb_array_elements')) {
        return Promise.resolve(
          lines.map((l) => ({
            currency: l.currency ?? 'INR',
            credit: l.credit ?? false,
            month: new Date(`${l.month ?? '2026-07'}-01T00:00:00.000Z`),
            country: l.country === undefined ? 'India' : l.country,
            region: l.region === undefined ? 'Karnataka' : l.region,
            label: l.label,
            rate: l.rate,
            base: BigInt(l.base),
            amount: BigInt(l.amount),
          })),
        );
      }
      return Promise.resolve(
        documents.map((d) => ({
          currency: d.currency ?? 'INR',
          credit: d.credit,
          documents: BigInt(d.documents),
        })),
      );
    }),
    taxRule: { count: jest.fn().mockResolvedValue(activeRules) },
  });

  it('reports no tax, and says why, when no rule is configured', async () => {
    const { service } = makeService({ prisma: taxPrisma([], 0) });
    const r = await service.tax(FROM, TO);
    expect(r.taxModelled).toBe(false);
    expect(r.byCurrency[0].netTaxMinor).toBe(0);
    expect(r.byCurrency[0].breakdown).toEqual([]);
    expect(r.note).toMatch(/no tax rule is active/i);
    // The taxable base is still reported, which is what it was always for.
    expect(r.byCurrency[0].taxableBaseMinor).toBe(107000);
  });

  /*
    QA: a cash sale cancelled with the cash handed back stayed in the tax tab's sales context
    (+Rs 750). It is no longer a sale. Cash that was kept still carries tax, so it stays in and is
    reported as its own figure.
  */
  it('sales context leaves out handed-back cash and states the kept cash', async () => {
    const revenueByCurrency = jest.fn((where: { AND: object[] }) =>
      Promise.resolve([
        {
          currency: 'INR',
          grossMinor: where.AND.some((c) => 'paymentMethod' in c) ? 30000 : 100000,
          bookingFeesMinor: 0,
          paymentFeesMinor: 0,
          organizerFeesMinor: 0,
          discountMinor: 0,
          netMinor: 0,
          confirmedBookings: 1,
        },
      ]),
    );
    const { service } = makeService({ prisma: taxPrisma([], 1), analytics: { revenueByCurrency } });
    const r = await service.tax(FROM, TO);
    const returnedCash = {
      NOT: { paymentMethod: 'CASH', status: 'CANCELLED', cashReturnedAt: { not: null } },
    };
    for (const [where] of revenueByCurrency.mock.calls) {
      expect(where.AND).toEqual(expect.arrayContaining([returnedCash]));
    }
    expect(r.byCurrency[0]).toMatchObject({ grossMinor: 100000, cashSalesMinor: 30000 });
  });

  it('keeps tax charged in rupees apart from tax charged in dollars', async () => {
    const { service } = makeService({
      prisma: taxPrisma(
        [
          { label: 'CGST', rate: 900, base: 10000, amount: 900 },
          {
            label: 'Sales tax',
            rate: 800,
            base: 5000,
            amount: 400,
            currency: 'USD',
            country: 'United States',
            region: 'Texas',
          },
        ],
        2,
      ),
    });
    const r = await service.tax(FROM, TO);
    const byCurrency = Object.fromEntries(r.byCurrency.map((c) => [c.currency, c]));
    expect(byCurrency.INR.netTaxMinor).toBe(900);
    expect(byCurrency.USD.netTaxMinor).toBe(400);
    expect(byCurrency.USD.breakdown).toEqual([
      {
        label: 'Sales tax',
        rateBasisPoints: 800,
        component: null,
        chargedMinor: 400,
        reversedMinor: 0,
        netMinor: 400,
        netBaseMinor: 5000,
      },
    ]);
  });

  it('takes credit-note tax off the tax charged, per rate, state and month', async () => {
    /*
      A March sale with CGST + SGST, refunded in part in April. Credit notes store their tax
      negative; the report shows it as "reversed" and nets it, in the month it was issued.
    */
    const { service } = makeService({
      prisma: taxPrisma(
        [
          { label: 'CGST', rate: 900, base: 10000, amount: 900, month: '2026-03' },
          { label: 'SGST', rate: 900, base: 10000, amount: 900, month: '2026-03' },
          { label: 'CGST', rate: 900, base: -4000, amount: -360, month: '2026-04', credit: true },
          { label: 'SGST', rate: 900, base: -4000, amount: -360, month: '2026-04', credit: true },
          { label: 'IGST', rate: 1800, base: 2000, amount: 360, region: 'Maharashtra' },
        ],
        6,
        [
          { credit: false, documents: 2 },
          { credit: true, documents: 1 },
        ],
      ),
    });
    const r = await service.tax(FROM, TO);
    const inr = r.byCurrency[0];

    expect(inr.taxChargedMinor).toBe(2160);
    expect(inr.taxReversedMinor).toBe(720);
    expect(inr.netTaxMinor).toBe(1440);
    expect(inr.invoices).toBe(2);
    expect(inr.creditNotes).toBe(1);
    expect(inr.breakdown.map((b) => [b.component, b.rateBasisPoints, b.netMinor])).toEqual([
      ['CGST', 900, 540],
      ['IGST', 1800, 360],
      ['SGST', 900, 540],
    ]);
    expect(inr.breakdown[0].netBaseMinor).toBe(6000);
    expect(inr.byMonth).toEqual([
      { month: '2026-03', chargedMinor: 1800, reversedMinor: 0, netMinor: 1800 },
      { month: '2026-04', chargedMinor: 0, reversedMinor: 720, netMinor: -720 },
      { month: '2026-07', chargedMinor: 360, reversedMinor: 0, netMinor: 360 },
    ]);
    expect(inr.byPlace.map((p) => [p.region, p.netMinor])).toEqual([
      ['Karnataka', 1080],
      ['Maharashtra', 360],
    ]);
  });

  it('reports what was charged, grouped by label AND rate', async () => {
    /*
      Cinema at 5% and a concert at 18% are both "CGST". Summing them into one line would
      hide exactly the split a filing has to state, so the rate is part of the key.
    */
    const { service } = makeService({
      prisma: taxPrisma(
        [
          { label: 'CGST', rate: 250, base: 1000, amount: 25 },
          { label: 'CGST', rate: 250, base: 2000, amount: 50, region: 'Kerala' },
          { label: 'CGST', rate: 900, base: 10000, amount: 900 },
          { label: 'SGST', rate: 900, base: 10000, amount: 900 },
        ],
        6,
      ),
    });
    const r = await service.tax(FROM, TO);

    expect(r.taxModelled).toBe(true);
    expect(r.byCurrency[0].netTaxMinor).toBe(1875);
    expect(
      r.byCurrency[0].breakdown.map((b) => [
        b.label,
        b.rateBasisPoints,
        b.netBaseMinor,
        b.netMinor,
      ]),
    ).toEqual([
      ['CGST', 250, 3000, 75],
      ['CGST', 900, 10000, 900],
      ['SGST', 900, 10000, 900],
    ]);
    expect(r.note).toMatch(/credit notes/i);
  });

  it('does not claim to be a filing', async () => {
    // The line between "what we collected" and "what you owe" is the one worth keeping.
    const { service } = makeService({ prisma: taxPrisma([], 3) });
    const r = await service.tax(FROM, TO);
    expect(r.note).toMatch(/not a tax return/i);
  });
});

describe('BusinessReportsService.topExperiences', () => {
  it('ranks by every booking but splits the amount into online sales and cash at the venue', async () => {
    const groupBy = jest
      .fn()
      // 1. the ranking: every confirmed booking, however it was paid
      .mockResolvedValueOnce([
        { eventId: 'e1', currency: 'INR', _sum: { subtotalMinor: 60000 }, _count: { _all: 6 } },
      ])
      // 2. the split by payment method, for the ranked events only
      .mockResolvedValueOnce([
        {
          eventId: 'e1',
          currency: 'INR',
          paymentMethod: 'ONLINE',
          _sum: { subtotalMinor: 40000 },
          _count: { _all: 4 },
        },
        {
          eventId: 'e1',
          currency: 'INR',
          paymentMethod: 'CASH',
          _sum: { subtotalMinor: 20000 },
          _count: { _all: 2 },
        },
      ]);
    const { service } = makeService({
      prisma: {
        booking: { groupBy },
        event: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { id: 'e1', title: 'Concert', experienceType: 'EVENT', movie: null },
            ]),
        },
      },
    });
    const r = await service.topExperiences(FROM, TO, 5);
    // Ranked per event and currency, never summed across currencies.
    expect(groupBy.mock.calls[0][0]).toEqual(
      expect.objectContaining({ by: ['eventId', 'currency'] }),
    );
    expect(groupBy.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        by: ['eventId', 'currency', 'paymentMethod'],
        where: expect.objectContaining({ eventId: { in: ['e1'] } }),
      }),
    );
    expect(r.experiences[0]).toEqual({
      eventId: 'e1',
      currency: 'INR',
      title: 'Concert',
      experienceType: 'EVENT',
      movieTitle: null,
      bookings: 6,
      onlineBookings: 4,
      venueBookings: 2,
      onlineSalesMinor: 40000,
      venueSalesMinor: 20000,
    });
    // Cash is never presented as payout money.
    expect(r.experiences[0]).not.toHaveProperty('grossMinor');
    expect(r.note).toMatch(/not paid out/);
  });

  /* A cash booking cancelled with the cash handed back is no longer a sale, as on By market. */
  it('leaves out cash bookings cancelled with the cash handed back', async () => {
    const groupBy = jest.fn().mockResolvedValue([]);
    const { service } = makeService({ prisma: { booking: { groupBy } } });
    await service.topExperiences(FROM, TO, 5);
    const returnedCash = {
      NOT: { paymentMethod: 'CASH', status: 'CANCELLED', cashReturnedAt: { not: null } },
    };
    expect(groupBy.mock.calls[0][0].where).toMatchObject(returnedCash);
  });

  it('an event with only online sales shows nothing collected at the venue', async () => {
    const groupBy = jest
      .fn()
      .mockResolvedValueOnce([
        { eventId: 'e2', currency: 'USD', _sum: { subtotalMinor: 5000 }, _count: { _all: 1 } },
      ])
      .mockResolvedValueOnce([
        {
          eventId: 'e2',
          currency: 'USD',
          paymentMethod: 'ONLINE',
          _sum: { subtotalMinor: 5000 },
          _count: { _all: 1 },
        },
      ]);
    const { service } = makeService({
      prisma: {
        booking: { groupBy },
        event: { findMany: jest.fn().mockResolvedValue([]) },
      },
    });
    const [row] = (await service.topExperiences(FROM, TO, 5)).experiences;
    expect(row).toMatchObject({
      onlineSalesMinor: 5000,
      venueSalesMinor: 0,
      venueBookings: 0,
    });
  });
});

describe('BusinessReportsService.growth', () => {
  it('returns new-user + new-booking series and reuses the retention helper', async () => {
    const { service, analytics } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([{ day: new Date('2026-07-01'), count: 5n }])
          .mockResolvedValueOnce([{ day: new Date('2026-07-01'), count: 10n }])
          .mockResolvedValueOnce([{ day: new Date('2026-07-01'), count: 2n }]),
      },
    });
    const r = await service.growth(FROM, TO);
    expect(analytics.repeatCustomers).toHaveBeenCalledWith({});
    expect(r.retention.rate).toBe(67);
    expect(r.newUsers).toEqual([{ day: '2026-07-01', count: 5 }]);
    expect(r.newBookings).toEqual([{ day: '2026-07-01', count: 10 }]);
    expect(r.newOrganizers).toEqual([{ day: '2026-07-01', count: 2 }]);
  });
});

describe('BusinessReportsService.paymentHealth', () => {
  const facts = (
    provider: string,
    status: string,
    count: number,
    more: { failureCode?: string; bookingStatus?: string; unopened?: boolean } = {},
  ) => ({
    provider,
    status,
    failureCode: more.failureCode ?? null,
    bookingStatus: more.bookingStatus ?? 'CONFIRMED',
    unopened: more.unopened ?? false,
    count: BigInt(count),
  });

  it('computes success rate overall and per provider, sorted by volume', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          .mockResolvedValue([
            facts('stripe', 'SUCCEEDED', 9),
            facts('stripe', 'FAILED', 1, { bookingStatus: 'EXPIRED' }),
            facts('razorpay', 'SUCCEEDED', 3),
            facts('razorpay', 'FAILED', 1, { bookingStatus: 'EXPIRED' }),
            facts('razorpay', 'PROCESSING', 2, { bookingStatus: 'PENDING_PAYMENT' }),
          ]),
      },
    });
    const r = await service.paymentHealth(FROM, TO);
    // 12 succeeded / 14 settled → 85.7% overall.
    expect(r.overallSuccessRate).toBe(85.7);
    // Sorted by settled volume desc: stripe (10) before razorpay (4).
    expect(r.providers.map((p) => p.provider)).toEqual(['stripe', 'razorpay']);
    expect(r.providers[0]).toMatchObject({ succeeded: 9, failed: 1, successRate: 90 });
    expect(r.providers[1]).toMatchObject({ succeeded: 3, failed: 1, pending: 2, successRate: 75 });
  });

  it('keeps abandoned and cancelled checkouts out of the failure rate', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest.fn().mockResolvedValue([
          facts('razorpay', 'SUCCEEDED', 8),
          facts('razorpay', 'REFUNDED', 1),
          facts('razorpay', 'FAILED', 1, { bookingStatus: 'EXPIRED' }),
          facts('razorpay', 'FAILED', 20, {
            failureCode: 'CHECKOUT_ABANDONED',
            bookingStatus: 'EXPIRED',
          }),
          facts('razorpay', 'FAILED', 5, {
            failureCode: 'CHECKOUT_CANCELLED',
            bookingStatus: 'CANCELLED',
          }),
          // Closed with its hold before anybody reached the gateway.
          facts('mock', 'FAILED', 40, { bookingStatus: 'EXPIRED', unopened: true }),
          facts('razorpay', 'FAILED', 1, {
            failureCode: 'LATE_CAPTURE_REFUNDED',
            bookingStatus: 'EXPIRED',
          }),
          facts('razorpay', 'PROCESSING', 2, { bookingStatus: 'CANCELLED' }),
        ]),
      },
    });
    const r = await service.paymentHealth(FROM, TO);
    // 9 paid (a refund does not unmake a payment) against 1 provider failure: 90%.
    expect(r.overallSuccessRate).toBe(90);
    const razorpay = r.providers.find((p) => p.provider === 'razorpay')!;
    expect(razorpay).toMatchObject({
      succeeded: 9,
      failed: 1,
      abandoned: 20,
      cancelled: 5,
      lateRefunded: 1,
      awaitingReconciliation: 2,
      successRate: 90,
    });
    expect(r.providers.find((p) => p.provider === 'mock')).toMatchObject({
      failed: 0,
      abandoned: 40,
      successRate: null,
    });
    expect(r.outcomes).toMatchObject({ PAYMENT_FAILED: 1, CHECKOUT_ABANDONED: 60 });
  });

  it('returns null rates when nothing has settled', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          .mockResolvedValue([
            facts('stripe', 'PROCESSING', 4, { bookingStatus: 'PENDING_PAYMENT' }),
          ]),
      },
    });
    const r = await service.paymentHealth(FROM, TO);
    expect(r.overallSuccessRate).toBeNull();
    expect(r.providers[0].successRate).toBeNull();
    expect(r.providers[0].pending).toBe(4);
  });
});

describe('toCsv (injection-safe)', () => {
  it('quotes fields, escapes embedded quotes, and neutralises formula injection', () => {
    const csv = toCsv(
      ['name', 'value'],
      [
        ['=SUM(A1)', 'he"llo, world'],
        ['+cmd', 'ok'],
      ],
    );
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('"name","value"');
    // Formula-leading cells get a `'` prefix; quotes are doubled.
    expect(lines[1]).toBe('"\'=SUM(A1)","he""llo, world"');
    expect(lines[2]).toBe('"\'+cmd","ok"');
  });

  it('dailyRevenueCsv leads with the currency, one row per day per currency', async () => {
    const { service } = makeService({
      prisma: {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([
            {
              day: new Date('2026-07-01'),
              currency: 'INR',
              gross: 60000n,
              bookingfee: 3000n,
              paymentfee: 1000n,
              bookings: 6n,
            },
          ])
          .mockResolvedValueOnce([]),
      },
    });
    const csv = await service.dailyRevenueCsv(FROM, TO);
    const lines = csv.split('\r\n');
    /*
      `currency` is the first column, not a footnote.

      A spreadsheet is where a mixed-currency export does the most damage: the first thing
      anyone does with a column of numbers is total it, and nothing in a CSV warns them that
      two of the rows are in a different unit.
    */
    expect(lines[0]).toBe(
      '"currency","day","grossMinor","discountMinor","bookingFeesMinor","paymentProcessingMinor",' +
        '"organizerPaidFeesMinor","ticketRefundsMinor","feesGivenBackMinor","taxGivenBackMinor",' +
        '"refundedToBuyersMinor","lostChargebacksMinor","netMinor","bookings","cashCollectedNotPaidOutMinor","cashBookings"',
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"INR"');
    expect(lines[1]).toContain('"2026-07-01"');
  });
});

describe('AdminBusinessReportsController role-gating', () => {
  it('restricts the whole controller to ADMIN / SUPER_ADMIN', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, AdminBusinessReportsController);
    expect(roles).toEqual([Role.ADMIN, Role.SUPER_ADMIN]);
  });
});

describe('Leave out test events (business performance reports only)', () => {
  /** Every SQL text the service sent, nested fragments included. */
  const allSql = (prisma: { $queryRaw: unknown }) =>
    (prisma.$queryRaw as jest.Mock).mock.calls
      .map(
        (call: unknown[]) =>
          (call[0] as string[]).join('?') +
          call
            .slice(1)
            .map((v) =>
              v && typeof v === 'object' && 'strings' in v
                ? (v as { strings: string[] }).strings.join('?')
                : '',
            )
            .join(' '),
      )
      .join('\n');

  it('is off by default: no report reads testMarkedAt and none says it left anything out', async () => {
    const { service, prisma } = makeService();
    const results = [
      await service.dailyRevenue(FROM, TO),
      await service.marketRevenue(FROM, TO),
      await service.organizerRevenue(FROM, TO),
      await service.growth(FROM, TO),
      await service.paymentHealth(FROM, TO),
      await service.topExperiences(FROM, TO),
    ];
    expect(allSql(prisma)).not.toContain('testMarkedAt');
    expect(JSON.stringify((prisma.booking.groupBy as jest.Mock).mock.calls)).not.toContain(
      'testMarkedAt',
    );
    for (const r of results) expect(r.testEventsLeftOut).toBe(false);
  });

  it('when asked, every sales, refund, booking and payment query leaves test events out', async () => {
    const { service, prisma } = makeService();
    const on = { excludeTestEvents: true };
    const results = [
      await service.dailyRevenue(FROM, TO, on),
      await service.marketRevenue(FROM, TO, on),
      await service.organizerRevenue(FROM, TO, undefined, on),
      await service.paymentHealth(FROM, TO, on),
    ];
    const calls = (prisma.$queryRaw as jest.Mock).mock.calls.length;
    // 2 per sales report (sales + refunds), 1 for payments.
    expect(calls).toBe(7);
    const every = (prisma.$queryRaw as jest.Mock).mock.calls.map((call: unknown[]) =>
      call
        .slice(1)
        .some(
          (v) =>
            !!v &&
            typeof v === 'object' &&
            'strings' in v &&
            (v as { strings: string[] }).strings.join('').includes('"testMarkedAt" IS NOT NULL'),
        ),
    );
    expect(every).toEqual(Array(7).fill(true));
    for (const r of results) expect(r.testEventsLeftOut).toBe(true);

    await service.topExperiences(FROM, TO, 10, on);
    expect((prisma.booking.groupBy as jest.Mock).mock.calls[0][0].where).toMatchObject({
      event: { testMarkedAt: null },
    });
  });

  it('Growth narrows only new bookings: users and organizers belong to no event', async () => {
    const { service, prisma } = makeService();
    await service.growth(FROM, TO, { excludeTestEvents: true });
    const sqls = (prisma.$queryRaw as jest.Mock).mock.calls.map((call: unknown[]) =>
      call
        .slice(1)
        .map((v) =>
          v && typeof v === 'object' && 'strings' in v
            ? (v as { strings: string[] }).strings.join('')
            : '',
        )
        .join('')
        .concat((call[0] as string[]).join('?')),
    );
    expect(sqls.filter((s: string) => s.includes('testMarkedAt'))).toHaveLength(1);
    expect(sqls.find((s: string) => s.includes('testMarkedAt'))).toContain('FROM "Booking" b');
  });

  it('a lost chargeback on a test event is left out with it', async () => {
    const { service, prisma } = makeService({
      prisma: {
        dispute: {
          findMany: jest.fn().mockResolvedValue([
            {
              amountMinor: 500,
              bookingId: 'b1',
              resolvedAt: LOST_IN,
              updatedAt: LOST_IN,
              payment: null,
            },
          ]),
        },
      },
    });
    await service.dailyRevenue(FROM, TO, { excludeTestEvents: true });
    expect((prisma.booking.findMany as jest.Mock).mock.calls[0][0].where).toMatchObject({
      event: { testMarkedAt: null },
    });
  });

  it('finance totals ignore it: fees, refunds, tax and settlement never read testMarkedAt', async () => {
    const { service, prisma } = makeService({
      prisma: {
        taxRule: { count: jest.fn().mockResolvedValue(0) },
        payment: { findMany: jest.fn().mockResolvedValue([]) },
      },
    });
    await service.platformFees(FROM, TO);
    await service.refunds(FROM, TO);
    await service.settlement();
    expect(allSql(prisma)).not.toContain('testMarkedAt');
  });

  it('the controller passes it to the performance reports only, never to the money-owed ones', async () => {
    const reports = {
      dailyRevenue: jest.fn(),
      marketRevenue: jest.fn(),
      organizerRevenue: jest.fn(),
      topExperiences: jest.fn(),
      growth: jest.fn(),
      paymentHealth: jest.fn(),
      settlement: jest.fn(),
      refunds: jest.fn(),
      platformFees: jest.fn(),
      tax: jest.fn(),
    };
    const c = new AdminBusinessReportsController(reports as never);
    const q = { from: '2026-07-01', to: '2026-07-31', excludeTestEvents: 'true' } as never;
    const res = {} as never;
    await c.dailyRevenue(q, res);
    await c.byMarket(q, res);
    await c.organizerRevenue(q, res);
    c.topExperiences(q);
    c.growth(q);
    c.paymentHealth(q);
    const on = { excludeTestEvents: true };
    expect(reports.dailyRevenue.mock.calls[0][2]).toEqual(on);
    expect(reports.marketRevenue.mock.calls[0][2]).toEqual(on);
    expect(reports.organizerRevenue.mock.calls[0][3]).toEqual(on);
    expect(reports.topExperiences.mock.calls[0][3]).toEqual(on);
    expect(reports.growth.mock.calls[0][2]).toEqual(on);
    expect(reports.paymentHealth.mock.calls[0][2]).toEqual(on);

    await c.settlement(q, res);
    await c.refunds(q, res);
    c.platformFees(q);
    c.tax(q);
    expect(reports.settlement).toHaveBeenCalledWith();
    expect(reports.refunds.mock.calls[0]).toHaveLength(2);
    expect(reports.platformFees.mock.calls[0]).toHaveLength(2);
    expect(reports.tax.mock.calls[0]).toHaveLength(2);
  });
});
