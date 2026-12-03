import { FeeMode } from '@eticketsgo/shared-types';
import { calculateFees, feeTierFromRule, type FeeTier } from './fee-calculator';
import { calculateFeesWithPolicy, policyFeeTiers } from './fee-policy';
import { PricingService } from './pricing.service';
import { PublicFeesService } from './public-fees.service';
import type { TaxRuleInput } from './tax-calculator';

/*
  Owner decision 2026-12-03: the platform fee band is chosen by EACH TICKET'S price, not by
  the order total. These tests pin the owner's four examples on the production schedule and
  every rule the owner listed: mixed prices, percentages without double charging, free
  tickets, discounts, limits, rounding, fee modes, policies, and checkout == public page.

  The schedule below is a FIXTURE copied from the production admin console (Booking fee
  rules, 2026-12-02). Nothing reads it at runtime: production reads its own FeeRule rows.
*/

type Rule = {
  minMinor: number;
  maxMinor: number | null;
  feeType: string;
  feeMinor: number;
  feePercentBps: number | null;
};
const rule = (
  minMinor: number,
  maxMinor: number | null,
  feeType: string,
  feeMinor: number,
  feePercentBps: number | null = null,
): Rule => ({ minMinor, maxMinor, feeType, feeMinor, feePercentBps });

const PROD_INR: Rule[] = [
  rule(100, 9_999, 'FIXED_PER_TICKET', 500), // Rs 1 - Rs 99.99: Rs 5 per ticket
  rule(10_000, 29_999, 'FIXED_PER_TICKET', 1_000), // Rs 100 - Rs 299.99: Rs 10
  rule(30_000, 59_999, 'FIXED_PER_TICKET', 2_000), // Rs 300 - Rs 599.99: Rs 20
  rule(60_000, 99_999, 'FIXED_PER_TICKET', 3_000), // Rs 600 - Rs 999.99: Rs 30
  rule(100_000, null, 'COMBINED', 500, 300), // Rs 1,000+: 3% + Rs 5 per ticket
];
const PROD_USD: Rule[] = [
  rule(0, 499, 'FIXED_PER_TICKET', 49), // $0 - $4.99: $0.49
  rule(500, 1_499, 'FIXED_PER_TICKET', 99), // $5 - $14.99: $0.99
  rule(1_500, 2_999, 'FIXED_PER_TICKET', 149), // $15 - $29.99: $1.49
  rule(3_000, 4_999, 'FIXED_PER_TICKET', 199), // $30 - $49.99: $1.99
  rule(5_000, null, 'COMBINED', 99, 300), // $50+: 3% + $0.99 per ticket
];

const tiers = (rules: Rule[]): FeeTier[] =>
  rules.map((r) => feeTierFromRule({ ...r, minFeeMinor: null, maxFeeMinor: null }));
const INR = tiers(PROD_INR);
const USD = tiers(PROD_USD);

type Line = { unitPriceMinor: number; quantity: number };
const subtotalOf = (lines: Line[]) => lines.reduce((s, l) => s + l.unitPriceMinor * l.quantity, 0);
const fees = (
  t: FeeTier[],
  lines: Line[],
  extra: Partial<Parameters<typeof calculateFees>[0]> = {},
) =>
  calculateFees({
    subtotalMinor: subtotalOf(lines),
    feeMode: FeeMode.CUSTOMER_PAYS,
    tiers: t,
    lines,
    ticketCount: lines.reduce((n, l) => n + (l.unitPriceMinor > 0 ? l.quantity : 0), 0),
    ...extra,
  });

describe("the owner's examples on the production schedule", () => {
  it.each([
    ['2 x Rs 80', INR, [{ unitPriceMinor: 8_000, quantity: 2 }], 1_000], // Rs 10
    ['3 x Rs 1,000', INR, [{ unitPriceMinor: 100_000, quantity: 3 }], 10_500], // Rs 105
    ['4 x $10', USD, [{ unitPriceMinor: 1_000, quantity: 4 }], 396], // $3.96
    ['3 x $50', USD, [{ unitPriceMinor: 5_000, quantity: 3 }], 747], // $7.47
  ])('%s', (_name, t, lines, expected) => {
    expect(fees(t, lines).bookingFeeMinor).toBe(expected);
  });
});

describe('each ticket in its own band', () => {
  it('a mixed cart charges each ticket kind by its own band', () => {
    // Rs 80 (Rs 5) + Rs 250 (Rs 10) x 2 + Rs 700 (Rs 30)
    const f = fees(INR, [
      { unitPriceMinor: 8_000, quantity: 1 },
      { unitPriceMinor: 25_000, quantity: 2 },
      { unitPriceMinor: 70_000, quantity: 1 },
    ]);
    expect(f.bookingFeeMinor).toBe(500 + 2 * 1_000 + 3_000);
    expect(f.feeBands?.map((b) => [b.tier.minMinor, b.ticketCount, b.feeMinor])).toEqual([
      [100, 1, 500],
      [10_000, 2, 2_000],
      [60_000, 1, 3_000],
    ]);
    // Several bands: there is no single per-ticket breakdown to snapshot.
    expect(f.platformFeeBreakdown).toBeUndefined();
  });

  it('a percentage is taken only of the tickets in its band, once', () => {
    // Rs 1,500 x 2 (3% of Rs 3,000 = Rs 90, + Rs 5 x 2) and Rs 200 x 3 (Rs 10 x 3)
    const f = fees(INR, [
      { unitPriceMinor: 150_000, quantity: 2 },
      { unitPriceMinor: 20_000, quantity: 3 },
    ]);
    expect(f.bookingFeeMinor).toBe(9_000 + 1_000 + 3_000);
    const combined = f.feeBands!.find((b) => b.tier.type === 'COMBINED')!;
    expect(combined.amountMinor).toBe(300_000); // not the Rs 3,600 order
  });

  it('a single band still snapshots its per-ticket breakdown exactly as before', () => {
    const f = fees(INR, [{ unitPriceMinor: 100_000, quantity: 3 }]);
    expect(f.platformFeeBreakdown).toEqual({
      type: 'COMBINED',
      percentBps: 300,
      fixedPerTicketMinor: 500,
      ticketCount: 3,
      percentPartMinor: 9_000,
      fixedPartMinor: 1_500,
    });
  });

  it.each([
    ['lowest edge Rs 1', 100, 500],
    ['Rs 99.99', 9_999, 500],
    ['Rs 100', 10_000, 1_000],
    ['Rs 299.99', 29_999, 1_000],
    ['Rs 300', 30_000, 2_000],
    ['Rs 999.99', 99_999, 3_000],
    ['Rs 1,000', 100_000, 3_500],
  ])('band edge %s, one ticket', (_n, price, expected) => {
    expect(fees(INR, [{ unitPriceMinor: price, quantity: 1 }]).bookingFeeMinor).toBe(expected);
  });

  it('one ticket costs exactly what it did under the order-total rule (no change)', () => {
    for (const price of [100, 4_999, 9_999, 10_000, 59_999, 99_999, 100_000, 123_457]) {
      const now = fees(INR, [{ unitPriceMinor: price, quantity: 1 }]);
      const countOnly = calculateFees({
        subtotalMinor: price,
        feeMode: FeeMode.CUSTOMER_PAYS,
        tiers: INR,
      });
      expect(now.bookingFeeMinor).toBe(countOnly.bookingFeeMinor);
    }
  });
});

describe('free tickets and free events', () => {
  it('a free event pays nothing at all', () => {
    const f = fees(INR, [{ unitPriceMinor: 0, quantity: 4 }]);
    expect([f.bookingFeeMinor, f.paymentFeeMinor, f.totalMinor]).toEqual([0, 0, 0]);
    expect(f.feeBands).toEqual([]);
  });

  it('free tickets in a mixed cart add nothing', () => {
    const paid = fees(INR, [{ unitPriceMinor: 25_000, quantity: 1 }]);
    const mixed = fees(INR, [
      { unitPriceMinor: 0, quantity: 3 },
      { unitPriceMinor: 25_000, quantity: 1 },
    ]);
    expect(mixed.bookingFeeMinor).toBe(paid.bookingFeeMinor);
    expect(mixed.feeBands?.[0].ticketCount).toBe(1);
  });

  it('a 100% coupon pays nothing', () => {
    const lines = [{ unitPriceMinor: 50_000, quantity: 2 }];
    const f = fees(INR, lines, { discountMinor: 100_000 });
    expect([f.bookingFeeMinor, f.paymentFeeMinor, f.totalMinor]).toEqual([0, 0, 0]);
  });
});

describe('discounts', () => {
  it('a ticket is banded by its price after its share of the discount', () => {
    // Rs 320 with Rs 30 off -> Rs 290: the Rs 100 - Rs 299.99 band (Rs 10), not Rs 20.
    const f = fees(INR, [{ unitPriceMinor: 32_000, quantity: 1 }], { discountMinor: 3_000 });
    expect(f.bookingFeeMinor).toBe(1_000);
  });

  it('the discount is shared across ticket kinds in proportion to their amounts', () => {
    // Rs 1,000 x 1 + Rs 1,000 x 1 with Rs 200 off: each pays 3% of Rs 900 (Rs 27) + Rs 5.
    const f = fees(
      INR,
      [
        { unitPriceMinor: 100_000, quantity: 1 },
        { unitPriceMinor: 100_000, quantity: 1 },
      ],
      { discountMinor: 20_000 },
    );
    // Rs 900 each falls in the Rs 600 - Rs 999.99 band: Rs 30 each.
    expect(f.bookingFeeMinor).toBe(6_000);
    expect(f.netSubtotalMinor).toBe(180_000);
  });

  it('a percentage is taken of the discounted amount', () => {
    // Rs 2,000 x 2 with Rs 400 off: Rs 1,800 each, 3% of Rs 3,600 = Rs 108 + Rs 10.
    const f = fees(INR, [{ unitPriceMinor: 200_000, quantity: 2 }], { discountMinor: 40_000 });
    expect(f.bookingFeeMinor).toBe(10_800 + 1_000);
  });
});

describe('rounding and limits', () => {
  it('a percentage is rounded once per band, half up', () => {
    // $50.01 x 3 = $150.03; 3% = 450.09 -> 450, + $0.99 x 3
    expect(fees(USD, [{ unitPriceMinor: 5_001, quantity: 3 }]).bookingFeeMinor).toBe(450 + 297);
    // $50.05 x 1: 3% = 150.15 -> 150
    expect(fees(USD, [{ unitPriceMinor: 5_005, quantity: 1 }]).bookingFeeMinor).toBe(150 + 99);
  });

  it("a band's minimum and maximum hold what that band charges", () => {
    const capped: FeeTier[] = [
      { minMinor: 0, maxMinor: 9_999, feeMinor: 500, type: 'FIXED_PER_TICKET', maxFeeMinor: 800 },
      { minMinor: 10_000, maxMinor: null, feeMinor: 1_000, type: 'FIXED_PER_TICKET' },
    ];
    const f = fees(capped, [
      { unitPriceMinor: 5_000, quantity: 4 }, // 4 x Rs 5 = Rs 20, held at Rs 8
      { unitPriceMinor: 20_000, quantity: 1 }, // Rs 10, no limit
    ]);
    expect(f.bookingFeeMinor).toBe(800 + 1_000);
  });

  it('a FLAT (per order) band is charged once, the largest one', () => {
    const flat: FeeTier[] = [
      { minMinor: 0, maxMinor: 9_999, feeMinor: 500 },
      { minMinor: 10_000, maxMinor: null, feeMinor: 1_500 },
    ];
    const f = fees(flat, [
      { unitPriceMinor: 5_000, quantity: 3 },
      { unitPriceMinor: 20_000, quantity: 2 },
    ]);
    expect(f.bookingFeeMinor).toBe(1_500);
  });
});

describe('fee modes, payment processing and add-ons', () => {
  const lines = [{ unitPriceMinor: 8_000, quantity: 2 }];

  it('organizer-absorbed and shared fees split the same per-ticket fee', () => {
    const attendee = fees(INR, lines);
    const absorbed = fees(INR, lines, { feeMode: FeeMode.ORGANIZER_PAYS });
    const shared = fees(INR, lines, { feeMode: FeeMode.SHARED });
    expect(absorbed.bookingFeeMinor).toBe(attendee.bookingFeeMinor);
    expect(absorbed.customerFeeMinor).toBe(0);
    expect(absorbed.totalMinor).toBe(16_000);
    expect(shared.customerFeeMinor + shared.organizerFeeMinor).toBe(
      attendee.bookingFeeMinor + attendee.paymentFeeMinor,
    );
  });

  it('payment processing stays 2% of tickets plus platform fee', () => {
    const f = fees(INR, lines);
    expect(f.paymentFeeMinor).toBe(Math.round((200 * (16_000 + 1_000)) / 10_000));
  });

  it('add-ons pay no platform fee but are inside payment processing', () => {
    const f = calculateFees({
      subtotalMinor: 16_000 + 5_000, // two Rs 80 tickets + a Rs 50 add-on
      feeMode: FeeMode.CUSTOMER_PAYS,
      tiers: INR,
      lines,
      ticketCount: 2,
    });
    expect(f.bookingFeeMinor).toBe(1_000);
    expect(f.paymentFeeMinor).toBe(Math.round((200 * (21_000 + 1_000)) / 10_000));
  });
});

describe('organizer and event fee policies', () => {
  const lines = [
    { unitPriceMinor: 8_000, quantity: 2 },
    { unitPriceMinor: 100_000, quantity: 1 },
  ];
  const base = () =>
    calculateFeesWithPolicy({
      subtotalMinor: subtotalOf(lines),
      feeMode: FeeMode.CUSTOMER_PAYS,
      lines,
      ticketCount: 3,
      baseTiers: INR,
      policy: null,
    });
  const withPolicy = (terms: Parameters<typeof policyFeeTiers>[0]) =>
    calculateFeesWithPolicy({
      subtotalMinor: subtotalOf(lines),
      feeMode: FeeMode.CUSTOMER_PAYS,
      lines,
      ticketCount: 3,
      baseTiers: INR,
      policy: { ...terms, applied: { id: 'p1' } as never },
    });

  it('the schedule prices each ticket by its own band', () => {
    // Rs 5 x 2 + (3% of Rs 1,000 + Rs 5)
    expect(base().fees.bookingFeeMinor).toBe(1_000 + 3_500);
  });

  it('a waiver still waives everything', () => {
    const o = withPolicy({ kind: 'WAIVE' });
    expect(o.fees.bookingFeeMinor).toBe(0);
    expect(o.feeWaivedMinor).toBe(4_500);
  });

  it('a policy never charges more than the per-ticket schedule', () => {
    const o = withPolicy({ kind: 'FIXED', feeMinor: 9_000 });
    expect(o.policy).toBeNull();
    expect(o.fees.bookingFeeMinor).toBe(4_500);
  });

  it('a cheaper policy applies across the whole order', () => {
    const o = withPolicy({ kind: 'FIXED', feeMinor: 2_000 });
    expect(o.fees.bookingFeeMinor).toBe(2_000);
    expect(o.baseBookingFeeMinor).toBe(4_500);
  });
});

/*
  Owner decision 2026-12-03 (second approval): "Standard flat booking fees must apply per
  ticket, not once per order. Preserve explicitly configured per-order fee types."
  In the configuration a fixed amount comes in two types, and the admin console names both:
    FIXED_PER_TICKET - "A fixed amount per ticket": the standard flat fee, per paid ticket.
    FLAT             - "A fixed amount per order": the explicit per-order type, once per order.
  Every active production band is FIXED_PER_TICKET or COMBINED (per ticket), so production
  charges every flat amount per ticket; FLAT stays per order only where an admin chose it.
*/
describe('flat fees: per ticket by default, per order only when configured so', () => {
  it('a standard flat fee (FIXED_PER_TICKET) is charged for every paid ticket', () => {
    expect(fees(INR, [{ unitPriceMinor: 8_000, quantity: 5 }]).bookingFeeMinor).toBe(5 * 500);
    expect(fees(USD, [{ unitPriceMinor: 2_000, quantity: 7 }]).bookingFeeMinor).toBe(7 * 149);
  });

  it('a band explicitly configured per order (FLAT) is charged once, whatever the count', () => {
    const perOrder: FeeTier[] = [{ minMinor: 0, maxMinor: null, feeMinor: 2_500, type: 'FLAT' }];
    expect(fees(perOrder, [{ unitPriceMinor: 8_000, quantity: 1 }]).bookingFeeMinor).toBe(2_500);
    expect(fees(perOrder, [{ unitPriceMinor: 8_000, quantity: 9 }]).bookingFeeMinor).toBe(2_500);
  });

  it('per-order and per-ticket bands in one cart: the per-order amount once, the rest per ticket', () => {
    const mixed: FeeTier[] = [
      { minMinor: 0, maxMinor: 9_999, feeMinor: 700, type: 'FLAT' },
      { minMinor: 10_000, maxMinor: null, feeMinor: 1_000, type: 'FIXED_PER_TICKET' },
    ];
    const f = fees(mixed, [
      { unitPriceMinor: 5_000, quantity: 3 }, // per order: Rs 7 once
      { unitPriceMinor: 20_000, quantity: 2 }, // per ticket: Rs 10 x 2
    ]);
    expect(f.bookingFeeMinor).toBe(700 + 2_000);
  });

  it('the stored default type of an old row is still per order (nothing configured changes)', () => {
    const legacy = feeTierFromRule({
      minMinor: 0,
      maxMinor: null,
      feeMinor: 900,
      feePercentBps: null,
      feeType: null as never,
      minFeeMinor: null,
      maxFeeMinor: null,
    });
    expect(fees([legacy], [{ unitPriceMinor: 8_000, quantity: 4 }]).bookingFeeMinor).toBe(900);
  });
});

describe('combined percentage and per-ticket fees in mixed carts', () => {
  it('each COMBINED band takes its percentage of its own tickets plus its fixed part per ticket', () => {
    const twoCombined: FeeTier[] = [
      { minMinor: 0, maxMinor: 49_999, feeMinor: 300, type: 'COMBINED', percentBps: 200 },
      { minMinor: 50_000, maxMinor: null, feeMinor: 500, type: 'COMBINED', percentBps: 300 },
    ];
    const f = fees(twoCombined, [
      { unitPriceMinor: 25_000, quantity: 2 }, // 2% of Rs 500 = Rs 10, + Rs 3 x 2
      { unitPriceMinor: 120_000, quantity: 3 }, // 3% of Rs 3,600 = Rs 108, + Rs 5 x 3
    ]);
    expect(f.bookingFeeMinor).toBe(1_000 + 600 + 10_800 + 1_500);
    expect(f.feeBands?.map((b) => b.feeMinor)).toEqual([1_600, 12_300]);
  });

  it('the production schedule: Rs 80 x 2 + Rs 1,200 x 2 + $ example agree with hand arithmetic', () => {
    const f = fees(INR, [
      { unitPriceMinor: 8_000, quantity: 2 }, // Rs 5 x 2
      { unitPriceMinor: 120_000, quantity: 2 }, // 3% of Rs 2,400 = Rs 72, + Rs 5 x 2
    ]);
    expect(f.bookingFeeMinor).toBe(1_000 + 7_200 + 1_000);
    const g = fees(USD, [
      { unitPriceMinor: 1_000, quantity: 1 }, // $0.99
      { unitPriceMinor: 4_000, quantity: 2 }, // $1.99 x 2
      { unitPriceMinor: 6_000, quantity: 1 }, // 3% of $60 = $1.80, + $0.99
    ]);
    expect(g.bookingFeeMinor).toBe(99 + 398 + 180 + 99);
  });
});

describe('band edges after a discount share', () => {
  it('a ticket whose discounted price falls between two bands stays in the lower band', () => {
    // Rs 100 x 2 with a Rs 0.01 coupon: Rs 99.995 each - below the Rs 100 band, so Rs 5 each.
    const f = fees(INR, [{ unitPriceMinor: 10_000, quantity: 2 }], { discountMinor: 1 });
    expect(f.bookingFeeMinor).toBe(2 * 500);
  });

  it('exactly on a band start is in that band', () => {
    expect(fees(INR, [{ unitPriceMinor: 10_000, quantity: 1 }]).bookingFeeMinor).toBe(1_000);
    expect(fees(INR, [{ unitPriceMinor: 9_999, quantity: 1 }]).bookingFeeMinor).toBe(500);
    expect(fees(USD, [{ unitPriceMinor: 5_000, quantity: 1 }]).bookingFeeMinor).toBe(150 + 99);
    expect(fees(USD, [{ unitPriceMinor: 4_999, quantity: 1 }]).bookingFeeMinor).toBe(199);
  });
});

describe('policies on mixed carts', () => {
  const lines = [
    { unitPriceMinor: 8_000, quantity: 2 },
    { unitPriceMinor: 100_000, quantity: 1 },
  ];
  const run = (terms: Parameters<typeof policyFeeTiers>[0]) =>
    calculateFeesWithPolicy({
      subtotalMinor: subtotalOf(lines),
      feeMode: FeeMode.CUSTOMER_PAYS,
      lines,
      ticketCount: 3,
      baseTiers: INR,
      policy: { ...terms, applied: { id: 'p1' } as never },
    });

  it('a per-ticket policy charges every paid ticket, whatever its price', () => {
    const o = run({ kind: 'FIXED_PER_TICKET', feeMinor: 300 });
    expect(o.fees.bookingFeeMinor).toBe(3 * 300);
  });

  it('a combined policy takes its percentage once of the whole order plus a fixed part per ticket', () => {
    const o = run({ kind: 'COMBINED', percentBps: 100, feeMinor: 100 });
    // 1% of Rs 1,160 = Rs 11.60, + Rs 1 x 3
    expect(o.fees.bookingFeeMinor).toBe(1_160 + 300);
  });

  it('a per-order fixed policy is charged once (its configured meaning)', () => {
    const o = run({ kind: 'FIXED', feeMinor: 1_500 });
    expect(o.fees.bookingFeeMinor).toBe(1_500);
  });
});

describe('tax on the per-ticket fee', () => {
  const gst = [
    { label: 'GST on fees', rateBasisPoints: 1_800, appliesTo: 'FEES', active: true },
  ] as TaxRuleInput[];

  it('tax on fees is levied on the per-ticket fee actually charged plus processing', () => {
    const f = fees(INR, [{ unitPriceMinor: 8_000, quantity: 2 }], { taxRules: gst });
    expect(f.bookingFeeMinor).toBe(1_000);
    const expectedTax = Math.round((1_800 * (f.bookingFeeMinor + f.paymentFeeMinor)) / 10_000);
    expect(f.taxMinor).toBe(expectedTax);
    expect(f.totalMinor).toBe(f.netSubtotalMinor + f.customerFeeMinor + f.taxMinor);
  });

  it('an organizer-absorbed fee is not taxed to the customer', () => {
    const f = fees(INR, [{ unitPriceMinor: 8_000, quantity: 2 }], {
      taxRules: gst,
      feeMode: FeeMode.ORGANIZER_PAYS,
    });
    expect(f.customerFeeMinor).toBe(0);
    expect(f.taxMinor).toBe(0);
  });
});

describe('checkout and the public page agree on the production schedule', () => {
  const rows = [
    ...PROD_INR.map((r, i) => ({ ...r, currency: 'INR', id: `in${i}` })),
    ...PROD_USD.map((r, i) => ({ ...r, currency: 'USD', id: `us${i}` })),
  ].map((r) => ({
    country: '*',
    region: '*',
    active: true,
    minFeeMinor: null,
    maxFeeMinor: null,
    label: null,
    ...r,
  }));
  const prisma = {
    feeRule: {
      findMany: jest.fn(({ where }: { where: { currency: string } }) =>
        Promise.resolve(rows.filter((r) => r.currency === where.currency)),
      ),
    },
  } as never;
  const tax = {
    quote: jest.fn().mockResolvedValue({
      taxLines: [],
      taxMinor: 0,
      taxAddedMinor: 0,
      provider: 'manual',
      providerRef: null,
    }),
  };
  const checkout = new PricingService(prisma, tax as never, { get: () => undefined } as never);
  const page = new PublicFeesService(prisma);

  it.each([
    ['IN', 'INR', 'India', [{ unitPriceMinor: 8_000, quantity: 2 }], 0, 1_000],
    ['IN', 'INR', 'India', [{ unitPriceMinor: 100_000, quantity: 3 }], 0, 10_500],
    ['US', 'USD', 'United States', [{ unitPriceMinor: 1_000, quantity: 4 }], 0, 396],
    ['US', 'USD', 'United States', [{ unitPriceMinor: 5_000, quantity: 3 }], 0, 747],
    [
      'IN',
      'INR',
      'India',
      [
        { unitPriceMinor: 0, quantity: 2 },
        { unitPriceMinor: 8_000, quantity: 1 },
        { unitPriceMinor: 70_000, quantity: 2 },
      ],
      5_000,
      null,
    ],
  ])('%s %j discount %i', async (code, currency, country, lines, discount, expected) => {
    const q = await checkout.quote(
      subtotalOf(lines as Line[]),
      'CUSTOMER_PAYS' as never,
      discount as number,
      currency as string,
      { country: country as string },
      lines as Line[],
    );
    const e = await page.estimate({
      country: code as string,
      lines: lines as Line[],
      discountMinor: discount as number,
    });
    if (expected != null) expect(q.bookingFeeMinor).toBe(expected);
    expect(e.platformFeeMinor).toBe(q.bookingFeeMinor);
    expect(e.paymentProcessingMinor).toBe(q.paymentFeeMinor);
    expect(e.totalBeforeTaxMinor).toBe(q.totalMinor);
  });
});
