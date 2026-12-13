import 'reflect-metadata';
import { BusinessReportsService } from './business-reports.service';
import { MARKETS } from '@eticketsgo/shared-types';

/**
 * The country view of the reports page.
 *
 * ── WHAT THIS PROTECTS ─────────────────────────────────────────────────────────────
 * "Business reports show only INR" was a report that could not be told apart from a broken one:
 * a market with nothing in it was simply absent. These tests hold the two properties that make
 * the answer readable - every configured market is present with its zeros, and the spellings of a
 * country in `Venue.country` fold into one row rather than splitting a market in half.
 *
 * They also hold the line that a currency is NOT a country: the rows carry both, and the money
 * stays in the currency it was taken in.
 */
const FROM = new Date('2026-09-01T00:00:00.000Z');
const TO = new Date('2026-09-30T23:59:59.999Z');

function makeService(sales: unknown[], refunds: unknown[]) {
  // Two $queryRaw calls, in the order `marketRevenue` awaits them.
  const $queryRaw = jest
    .fn()
    .mockResolvedValueOnce(sales)
    .mockResolvedValueOnce(refunds)
    .mockResolvedValue([]);
  // No lost chargebacks unless a test says so.
  const prisma = {
    $queryRaw,
    dispute: { findMany: jest.fn().mockResolvedValue([]) },
    booking: { findMany: jest.fn().mockResolvedValue([]) },
  } as never;
  return new BusinessReportsService(prisma, {} as never, {} as never);
}

const sale = (country: string | null, currency: string, over: Record<string, unknown> = {}) => ({
  country,
  currency,
  gross: 100_000n,
  bookingfee: 5_000n,
  paymentfee: 2_000n,
  bookings: 4n,
  organizers: 2n,
  events: 3n,
  ...over,
});

describe('business reports: by market', () => {
  it('lists every configured market, with zeros for the ones that sold nothing', async () => {
    const service = makeService([sale('India', 'INR')], []);

    const report = await service.marketRevenue(FROM, TO);

    expect(report.markets).toHaveLength(MARKETS.length);
    const india = report.markets.find((m) => m.country === 'India');
    expect(india).toMatchObject({ code: 'IN', currency: 'INR', bookings: 4, configured: true });

    // The half that answers "why do I only see rupees" without anybody having to ask.
    const us = report.markets.find((m) => m.code === 'US');
    expect(us).toMatchObject({ currency: 'USD', bookings: 0, grossMinor: 0, configured: true });
  });

  it('folds the spellings of one country into one row', async () => {
    /* `Venue.country` holds whatever was typed before the dropdown existed. */
    const service = makeService([sale('India', 'INR'), sale('IN', 'INR', { gross: 50_000n })], []);

    const report = await service.marketRevenue(FROM, TO);

    const india = report.markets.filter((m) => m.country === 'India');
    expect(india).toHaveLength(1);
    expect(india[0].grossMinor).toBe(150_000);
    expect(india[0].bookings).toBe(8);
  });

  it('keeps one country per currency and never adds two currencies together', async () => {
    const service = makeService(
      [sale('India', 'INR'), sale('United States', 'USD', { gross: 2_000n })],
      [],
    );

    const report = await service.marketRevenue(FROM, TO);

    const traded = report.markets.filter((m) => m.bookings > 0);
    expect(traded.map((m) => [m.country, m.currency, m.grossMinor])).toEqual([
      ['India', 'INR', 100_000],
      ['United States', 'USD', 2_000],
    ]);
  });

  const refund = (amount: bigint, feesReturned = 0n, taxAdded = 0n, refunds = 1n) => ({
    country: 'India',
    currency: 'INR',
    amount,
    taxadded: taxAdded,
    feesreturned: feesReturned,
    refunds,
  });

  it('subtracts refunds within the market that made them', async () => {
    const service = makeService([sale('India', 'INR')], [refund(30_000n)]);

    const report = await service.marketRevenue(FROM, TO);

    const india = report.markets.find((m) => m.country === 'India');
    expect(india).toMatchObject({ ticketRefundsMinor: 30_000, netMinor: 70_000 });
  });

  /*
    A cancellation returns the buyer the fees too. Those fees were never in gross sales, so taking
    them off net drove it below zero (PROD: Rs 99 sold, Rs 100.98 refunded, net -Rs 1.98).
  */
  it('takes only the ticket part of a cancellation refund off net', async () => {
    const service = makeService(
      [sale('India', 'INR', { gross: 9_900n, bookingfee: 198n, paymentfee: 0n, bookings: 1n })],
      [refund(10_098n, 198n)],
    );

    const india = (await service.marketRevenue(FROM, TO)).markets.find(
      (m) => m.country === 'India',
    );

    expect(india).toMatchObject({
      grossMinor: 9_900,
      bookingFeesMinor: 198,
      paymentFeesMinor: 0,
      ticketRefundsMinor: 9_900,
      feesGivenBackMinor: 198,
      refundedToBuyersMinor: 10_098,
      netMinor: 0,
    });
  });

  it('keeps booking fees and payment processing apart', async () => {
    const service = makeService([sale('India', 'INR')], []);

    const india = (await service.marketRevenue(FROM, TO)).markets.find(
      (m) => m.country === 'India',
    );

    expect(india).toMatchObject({ bookingFeesMinor: 5_000, paymentFeesMinor: 2_000 });
    expect(india).not.toHaveProperty('platformFeesMinor');
  });

  it('counts each refund in a group of identical refunds', async () => {
    // Three identical cancellation refunds come back as one grouped row with refunds = 3.
    const service = makeService([sale('India', 'INR')], [refund(1_050n, 50n, 0n, 3n)]);

    const india = (await service.marketRevenue(FROM, TO)).markets.find(
      (m) => m.country === 'India',
    );

    expect(india).toMatchObject({
      ticketRefundsMinor: 3_000,
      feesGivenBackMinor: 150,
      refundedToBuyersMinor: 3_150,
      netMinor: 97_000,
    });
  });

  it('takes coupon discounts off net (full refund of a discounted ticket nets to zero)', async () => {
    const service = makeService(
      [sale('India', 'INR', { gross: 100_000n, discount: 10_000n, bookings: 1n })],
      [refund(90_000n)],
    );

    const india = (await service.marketRevenue(FROM, TO)).markets.find(
      (m) => m.country === 'India',
    );

    expect(india).toMatchObject({ discountMinor: 10_000, ticketRefundsMinor: 90_000, netMinor: 0 });
  });

  it('reports cash collected at the venue beside the online figures, never inside them', async () => {
    const service = makeService([sale('India', 'INR', { cash: 25_000n, cashbookings: 2n })], []);

    const india = (await service.marketRevenue(FROM, TO)).markets.find(
      (m) => m.country === 'India',
    );

    expect(india).toMatchObject({
      grossMinor: 100_000,
      netMinor: 100_000,
      cashCollectedMinor: 25_000,
      cashBookings: 2,
    });
  });

  it('lists a market whose only sales were cash', async () => {
    const service = makeService(
      [
        sale('India', 'INR', {
          gross: 0n,
          bookingfee: 0n,
          paymentfee: 0n,
          bookings: 0n,
          cash: 5_000n,
          cashbookings: 1n,
        }),
      ],
      [],
    );

    const india = (await service.marketRevenue(FROM, TO)).markets.find(
      (m) => m.country === 'India',
    );

    expect(india).toMatchObject({ bookings: 0, cashBookings: 1, cashCollectedMinor: 5_000 });
  });

  it('exports the split fee and refund columns', async () => {
    const service = makeService([sale('India', 'INR')], [refund(10_098n, 198n)]);

    const [header, row] = (await service.marketRevenueCsv(FROM, TO)).split('\r\n');

    expect(header).toBe(
      '"country","countryCode","currency","configuredMarket","grossMinor","discountMinor",' +
        '"bookingFeesMinor","paymentProcessingMinor","organizerPaidFeesMinor","ticketRefundsMinor",' +
        '"feesGivenBackMinor","taxGivenBackMinor","refundedToBuyersMinor","lostChargebacksMinor",' +
        '"netMinor","bookings",' +
        '"cashCollectedNotPaidOutMinor","cashBookings","organizers","events"',
    );
    expect(row).toBe(
      '"India","IN","INR","yes","100000","0","5000","2000","0","9900","198","0","10098","0","90100",' +
        '"4","0","0","2","3"',
    );
  });

  it('names a country the platform has no market configuration for rather than hiding it', async () => {
    /* A venue in a country we cannot take money in is a data problem worth seeing. */
    const service = makeService([sale('Ruritania', 'INR')], []);

    const report = await service.marketRevenue(FROM, TO);

    const row = report.markets.find((m) => m.country === 'Ruritania');
    expect(row).toMatchObject({ configured: false, code: null, bookings: 4 });
  });

  it('reports a sale whose venue has no country at all, said out loud', async () => {
    const service = makeService([sale(null, 'INR')], []);

    const report = await service.marketRevenue(FROM, TO);

    expect(report.markets.some((m) => m.country === 'Country not recorded')).toBe(true);
  });
});
