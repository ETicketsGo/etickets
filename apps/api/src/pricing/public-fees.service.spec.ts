import { PublicFeesService, publicFeeMarkets } from './public-fees.service';

/*
  Fixture: the schedule an admin had published on 2026-12-02 (admin console screenshot). A
  fixture only - the service reads whatever the table holds; these numbers are here so the
  boundaries and the order-basis are pinned with realistic bands.
*/
let n = 0;
const band = (
  currency: string,
  country: string,
  minMinor: number,
  maxMinor: number | null,
  feeType: string,
  feeMinor: number,
  feePercentBps: number | null = null,
  region = '*',
) => ({
  id: `r${++n}`,
  label: 'x',
  currency,
  country,
  region,
  minMinor,
  maxMinor,
  feeMinor,
  feeType,
  feePercentBps,
  minFeeMinor: null,
  maxFeeMinor: null,
  active: true,
});

const INR = [
  band('INR', 'India', 100, 9_999, 'FIXED_PER_TICKET', 500),
  band('INR', 'India', 10_000, 29_999, 'FIXED_PER_TICKET', 1_000),
  band('INR', 'India', 30_000, 59_999, 'FIXED_PER_TICKET', 2_000),
  band('INR', 'India', 60_000, 99_999, 'FIXED_PER_TICKET', 3_000),
  band('INR', 'India', 100_000, null, 'COMBINED', 500, 300),
];
const USD = [
  band('USD', 'United States', 0, 499, 'FIXED_PER_TICKET', 49),
  band('USD', 'United States', 500, 1_499, 'FIXED_PER_TICKET', 99),
  band('USD', 'United States', 1_500, 2_999, 'FIXED_PER_TICKET', 149),
  band('USD', 'United States', 3_000, 4_999, 'FIXED_PER_TICKET', 199),
  band('USD', 'United States', 5_000, null, 'COMBINED', 99, 300),
];

function service(rows = [...INR, ...USD]) {
  const findMany = jest.fn(async ({ where }: { where: { currency: string; active: boolean } }) =>
    rows.filter((r) => r.active && r.currency === where.currency),
  );
  const svc = new PublicFeesService({ feeRule: { findMany } } as never);
  return { svc, findMany };
}

const one = (unitPriceMinor: number, quantity = 1) => [{ unitPriceMinor, quantity }];

describe('PublicFeesService', () => {
  it('publishes India first, then the United States: the markets with an operating company', () => {
    expect(publicFeeMarkets().map((m) => m.code)).toEqual(['IN', 'US']);
  });

  it('returns the stored bands, the payment line and the operating company per market', async () => {
    const [india, us] = await service().svc.schedules();
    expect(india).toMatchObject({
      country: 'IN',
      currency: 'INR',
      configured: true,
      bandBasis: 'TICKET_PRICE',
      paymentProcessingBps: 200,
      operator: 'DeepTrics Software Solutions Private Limited',
      hasRegionalBands: false,
    });
    expect(india.bands.map((b) => [b.minMinor, b.maxMinor, b.type, b.feeMinor])).toEqual([
      [100, 9_999, 'FIXED_PER_TICKET', 500],
      [10_000, 29_999, 'FIXED_PER_TICKET', 1_000],
      [30_000, 59_999, 'FIXED_PER_TICKET', 2_000],
      [60_000, 99_999, 'FIXED_PER_TICKET', 3_000],
      [100_000, null, 'COMBINED', 500],
    ]);
    expect(us).toMatchObject({ country: 'US', currency: 'USD', operator: 'DeepTrics LLC' });
  });

  it('changes when an admin publishes a change: nothing is held but a one-minute cache', async () => {
    const rows = [...INR];
    const { svc, findMany } = service(rows);
    const v1 = (await svc.schedule('IN')).scheduleVersion;
    await svc.schedule('IN');
    expect(findMany).toHaveBeenCalledTimes(1);
    rows[0] = { ...rows[0], feeMinor: 700 };
    (svc as unknown as { cache: Map<string, unknown> }).cache.clear();
    const after = await svc.schedule('IN');
    expect(after.bands[0].feeMinor).toBe(700);
    expect(after.scheduleVersion).not.toBe(v1);
  });

  it('says so, and estimates nothing, for a market with no published bands', async () => {
    const { svc } = service([...INR]);
    expect((await svc.schedule('US')).configured).toBe(false);
    await expect(svc.estimate({ country: 'US', lines: one(1_000) })).rejects.toThrow(
      /No fee schedule/,
    );
  });

  it('refuses a country with no public fee page', async () => {
    await expect(service().svc.schedule('FR')).rejects.toThrow(/do not publish/);
  });

  it('flags regional bands without letting them change the national schedule', async () => {
    const s = await service([
      ...INR,
      band('INR', 'India', 0, null, 'FLAT', 0, null, 'Andhra Pradesh'),
    ]).svc.schedule('India');
    expect(s.hasRegionalBands).toBe(true);
    expect(s.bands).toHaveLength(5);
  });

  describe('estimates, India', () => {
    const { svc } = service();
    const fee = async (lines: { unitPriceMinor: number; quantity: number }[], discount = 0) =>
      svc.estimate({ country: 'IN', lines, discountMinor: discount });

    it.each([
      [100, 500],
      [9_999, 500],
      [10_000, 1_000],
      [29_999, 1_000],
      [30_000, 2_000],
      [59_999, 2_000],
      [60_000, 3_000],
      [99_999, 3_000],
      [100_000, 3_500], // 3% of Rs 1,000 + Rs 5
    ])('one ticket at %i paise: platform fee %i', async (price, expected) => {
      expect((await fee(one(price))).platformFeeMinor).toBe(expected);
    });

    it('a free order pays nothing at all', async () => {
      const e = await fee(one(0, 4));
      expect(e).toMatchObject({ platformFeeMinor: 0, paymentProcessingMinor: 0, band: null });
      expect(e.totalBeforeTaxMinor).toBe(0);
    });

    it('3% + Rs 5 per ticket on three Rs 1,000 tickets is Rs 105', async () => {
      expect((await fee(one(100_000, 3))).platformFeeMinor).toBe(10_500);
    });

    it('each ticket is banded by its own price: two Rs 80 tickets pay Rs 5 each', async () => {
      const e = await fee(one(8_000, 2));
      expect(e.band?.minMinor).toBe(100);
      expect(e.platformFeeMinor).toBe(1_000); // Rs 5 x 2 (the order-total rule charged Rs 20)
      expect(e.bands).toEqual([
        { band: expect.objectContaining({ minMinor: 100 }), ticketCount: 2, feeMinor: 1_000 },
      ]);
    });

    it('a free ticket in a mixed cart is not charged the per-ticket part', async () => {
      const e = await fee([
        { unitPriceMinor: 0, quantity: 2 },
        { unitPriceMinor: 50_000, quantity: 1 },
      ]);
      expect(e.paidTickets).toBe(1);
      expect(e.platformFeeMinor).toBe(2_000);
    });

    it('a discount is taken first and can move the order into a lower band', async () => {
      const e = await fee(one(30_000), 1_000);
      expect(e.netSubtotalMinor).toBe(29_000);
      expect(e.platformFeeMinor).toBe(1_000);
    });

    it('payment processing is 2% of tickets plus platform fee, rounded to the paisa', async () => {
      const e = await fee(one(49_900));
      // (49,900 + 2,000) * 2% = 1,038
      expect(e.paymentProcessingMinor).toBe(1_038);
      expect(e.totalBeforeTaxMinor).toBe(49_900 + 2_000 + 1_038);
      expect(e.excludes).toContain('TAX');
    });
  });

  describe('estimates, United States', () => {
    const { svc } = service();
    it.each([
      [499, 49],
      [500, 99],
      [1_499, 99],
      [1_500, 149],
      [3_000, 199],
      [4_999, 199],
      [5_000, 249], // 3% of $50 + $0.99
    ])('one ticket at %i cents: platform fee %i', async (price, expected) => {
      expect((await svc.estimate({ country: 'US', lines: one(price) })).platformFeeMinor).toBe(
        expected,
      );
    });

    it('rounds the percentage once, on the order', async () => {
      // 3% of $166.65 = 499.95 cents -> 500, plus 3 x $0.99
      const e = await svc.estimate({ country: 'US', lines: one(5_555, 3) });
      expect(e.platformFeeMinor).toBe(500 + 297);
    });
  });
});
