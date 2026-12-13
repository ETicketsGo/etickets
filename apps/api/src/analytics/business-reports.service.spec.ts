import 'reflect-metadata';
import { Role } from '@eticketsgo/shared-types';
import { BusinessReportsService, resolveRange, toCsv } from './business-reports.service';
import { AdminBusinessReportsController } from './business-reports.controller';
import { ROLES_KEY } from '../common/decorators';

const FROM = new Date('2026-07-01T00:00:00.000Z');
const TO = new Date('2026-07-31T23:59:59.999Z');

function makeService(
  overrides: {
    prisma?: Record<string, unknown>;
    analytics?: Record<string, unknown>;
    payouts?: Record<string, unknown>;
  } = {},
) {
  const prisma = {
    booking: { groupBy: jest.fn().mockResolvedValue([]) },
    refund: { groupBy: jest.fn().mockResolvedValue([]) },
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
      ticketRefundsMinor: 0,
      feeRefundsMinor: 0,
      refundedToBuyersMinor: 0,
      netMinor: 60000,
      bookings: 6,
    });
    expect(inr.series[1]).toEqual({
      day: '2026-07-02',
      grossMinor: 40000,
      bookingFeesMinor: 2000,
      paymentFeesMinor: 1000,
      ticketRefundsMinor: 8000,
      feeRefundsMinor: 0,
      refundedToBuyersMinor: 8000,
      netMinor: 32000,
      bookings: 4,
    });
    expect(inr.totals).toEqual({
      grossMinor: 100000,
      bookingFeesMinor: 5000,
      paymentFeesMinor: 2000,
      ticketRefundsMinor: 8000,
      feeRefundsMinor: 0,
      refundedToBuyersMinor: 8000,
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
      feeRefundsMinor: 198,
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
});

describe('BusinessReportsService.organizerRevenue', () => {
  it('composes per-org gross/net/refunds sorted by gross desc (net mirrors payout math)', async () => {
    const { service } = makeService({
      prisma: {
        booking: {
          groupBy: jest.fn().mockResolvedValue([
            {
              organizationId: 'o2',
              currency: 'INR',
              _sum: {
                subtotalMinor: 50000,
                organizerFeeMinor: 1000,
                bookingFeeMinor: 2000,
                paymentFeeMinor: 1000,
              },
              _count: { _all: 5 },
            },
            {
              organizationId: 'o1',
              currency: 'INR',
              _sum: {
                subtotalMinor: 100000,
                organizerFeeMinor: 3000,
                bookingFeeMinor: 5000,
                paymentFeeMinor: 2000,
              },
              _count: { _all: 10 },
            },
          ]),
        },
        // Refunds are joined to Booking for their currency, so this is a raw query now.
        $queryRaw: jest.fn().mockResolvedValue([
          {
            organizationid: 'o1',
            currency: 'INR',
            amount: 8000n,
            taxadded: 0n,
            feesreturned: 0n,
            refunds: 1n,
          },
        ]),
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
      ticketRefundsMinor: 8000,
      feeRefundsMinor: 0,
      refundedToBuyersMinor: 8000,
      netMinor: 89000, // 100000 - 3000 organizer fee - 8000 refunds
      bookings: 10,
    });
    expect(r.organizers[1].netMinor).toBe(49000); // 50000 - 1000 - 0
  });

  it('applies a top-N limit', async () => {
    const { service } = makeService({
      prisma: {
        booking: {
          groupBy: jest.fn().mockResolvedValue([
            {
              organizationId: 'o1',
              currency: 'INR',
              _sum: { subtotalMinor: 100 },
              _count: { _all: 1 },
            },
            {
              organizationId: 'o2',
              currency: 'INR',
              _sum: { subtotalMinor: 50 },
              _count: { _all: 1 },
            },
          ]),
        },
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
        booking: {
          groupBy: jest.fn().mockResolvedValue([
            {
              organizationId: 'in1',
              currency: 'INR',
              _sum: { subtotalMinor: 100000 },
              _count: { _all: 9 },
            },
            {
              organizationId: 'in2',
              currency: 'INR',
              _sum: { subtotalMinor: 90000 },
              _count: { _all: 8 },
            },
            {
              organizationId: 'us1',
              currency: 'USD',
              _sum: { subtotalMinor: 2000 },
              _count: { _all: 1 },
            },
          ]),
        },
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
  it('returns totals (reused), by-status groups and a by-day series, per currency', async () => {
    const { service, analytics } = makeService({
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
    expect(analytics.refundStatsByCurrency).toHaveBeenCalledTimes(1);
    const inr = r.byCurrency.find((c) => c.currency === 'INR')!;
    expect(inr.totals).toEqual({ count: 2, amountMinor: 8000 });
    expect(inr.byStatus).toHaveLength(2);
    expect(inr.byDay).toEqual([{ day: '2026-07-02', count: 2, amountMinor: 8000 }]);
    // The dollar request is its own block — not 5700 of something under REQUESTED.
    const usd = r.byCurrency.find((c) => c.currency === 'USD')!;
    expect(usd.totals).toEqual({ count: 0, amountMinor: 0 });
    expect(usd.byStatus).toEqual([{ status: 'REQUESTED', count: 1, amountMinor: 700 }]);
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
          .mockResolvedValueOnce([]),
      },
    });
    const r = await service.platformFees(FROM, TO);
    // Booking fee and payment processing are two figures: processing is never platform income.
    expect(r.byCurrency[0].totals).toEqual({
      bookingFeesMinor: 3000,
      paymentFeesMinor: 1000,
      feeRefundsMinor: 0,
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
  it('ranks events by bookings and joins the title', async () => {
    const { service, prisma } = makeService({
      prisma: {
        booking: {
          groupBy: jest.fn().mockResolvedValue([
            {
              eventId: 'e1',
              currency: 'INR',
              _sum: { subtotalMinor: 60000 },
              _count: { _all: 6 },
            },
          ]),
        },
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
    // Gross is grouped per currency, never summed across them.
    expect(prisma.booking.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ by: ['eventId', 'currency'] }),
    );
    expect(r.experiences[0]).toEqual({
      eventId: 'e1',
      currency: 'INR',
      title: 'Concert',
      experienceType: 'EVENT',
      movieTitle: null,
      bookings: 6,
      grossMinor: 60000,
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
      '"currency","day","grossMinor","bookingFeesMinor","paymentProcessingMinor",' +
        '"ticketRefundsMinor","feeRefundsMinor","refundedToBuyersMinor","netMinor","bookings"',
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
