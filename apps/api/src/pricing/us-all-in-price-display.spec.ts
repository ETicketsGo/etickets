import { FeeMode } from '@eticketsgo/shared-types';
import { AdvertisedPriceService } from './advertised-price.service';
import type { ProcessingFeeRate } from './fee-calculator';
import {
  MARKET_PRICE_DISPLAY_DEFAULTS,
  parsePriceDisplayByMarket,
  PriceDisplayPolicy,
} from './price-display';
import { providerRateOf } from './processing-fee-settings.service';
import { PricingService } from './pricing.service';
import type { FeePolicyRow } from './fee-policy';
import { POLICY_END_MARGIN_MS, POLICY_ORDER_MARGIN } from './advertised-price.service';

/**
 * US all-in ticket pricing (issue #785, FTC 16 CFR Part 464).
 *
 * Three things are pinned here:
 *   1. the display mode resolves PER MARKET: the US is all-in by default, India stays itemised,
 *      and either can be set explicitly;
 *   2. a US ticket's all-in price is the checkout total for that ticket - same bands, same
 *      processing fee (FLAT or COST_RECOVERY), same rounding - and is never less than what a
 *      buyer of 2 or 5 of them pays per ticket;
 *   3. the display mode changes NO charged amount: the quote is identical under every mode.
 */

/** A US-style schedule: a per-ticket booking fee band, as configured for USD. */
const USD_RULES = [
  {
    minMinor: 0,
    maxMinor: null,
    feeMinor: 150,
    feeType: 'FIXED_PER_TICKET',
    country: '*',
    region: '*',
  },
];

const FLAT_2: ProcessingFeeRate = { percentBps: 200, fixedMinor: 0 };
const FLAT_29_30: ProcessingFeeRate = { percentBps: 290, fixedMinor: 30 };
const COST_RECOVERY: ProcessingFeeRate = {
  mode: 'COST_RECOVERY',
  percentBps: 200,
  fixedMinor: 0,
  provider: providerRateOf('USD', null),
};

function configOf(env: Record<string, string | undefined>) {
  return { get: (key: string) => env[key] };
}

/** The seeded US schedule: FLAT bands, charged once per ORDER (prisma/seed.ts). */
const USD_SEEDED_FLAT_RULES = [
  { minMinor: 0, maxMinor: 999, feeMinor: 49, country: 'United States', region: '*' },
  { minMinor: 1_000, maxMinor: 2_499, feeMinor: 99, country: 'United States', region: '*' },
  { minMinor: 2_500, maxMinor: 4_999, feeMinor: 149, country: 'United States', region: '*' },
  { minMinor: 5_000, maxMinor: null, feeMinor: 199, country: 'United States', region: '*' },
];

/** US sales tax of 8.625%, ADDED on tickets and fees (exclusive), as a US state levies it. */
function salesTax(rateBps: number) {
  return {
    quote: jest.fn(async (req: { netSubtotalMinor: number; customerFeeMinor: number }) => {
      if (rateBps === 0) return { taxLines: [], taxMinor: 0, taxAddedMinor: 0 };
      const baseMinor = req.netSubtotalMinor + req.customerFeeMinor;
      const amountMinor = Math.round((baseMinor * rateBps) / 10_000);
      return {
        taxLines: [
          {
            label: 'Sales tax',
            rateBasisPoints: rateBps,
            baseMinor,
            amountMinor,
            basis: 'TICKETS_AND_FEES',
            inclusive: false,
          },
        ],
        taxMinor: amountMinor,
        taxAddedMinor: amountMinor,
      };
    }),
  };
}

function harness(
  rate: ProcessingFeeRate,
  env: Record<string, string | undefined> = {},
  usdRules: unknown[] = USD_RULES,
  opts: { taxBps?: number; policy?: FeePolicyRow | null; withPricing?: boolean } = {},
) {
  let rules = usdRules;
  const prisma = {
    feeRule: {
      findMany: jest.fn(async ({ where }: { where: { currency: string } }) =>
        where.currency === 'USD' ? rules : [],
      ),
    },
  };
  const fees = { rateFor: async () => rate, cachedRateFor: async () => rate };
  const tax = salesTax(opts.taxBps ?? 0);
  const resolver =
    opts.policy === undefined ? undefined : { resolve: jest.fn(async () => opts.policy ?? null) };
  const config = configOf(env);
  const pricing = new PricingService(
    prisma as never,
    tax as never,
    config as never,
    resolver as never,
    fees as never,
  );
  const advertised = new AdvertisedPriceService(
    prisma as never,
    config as never,
    resolver as never,
    fees as never,
    opts.withPricing === false ? undefined : pricing,
  );
  const setRules = (next: unknown[]) => {
    rules = next;
  };
  return { advertised, pricing, prisma, setRules };
}

const US_PLACE = { country: 'US', region: 'CA' };

async function checkoutTotal(
  pricing: PricingService,
  unitMinor: number,
  quantity: number,
  currency = 'USD',
  place: { country: string; region: string } = US_PLACE,
) {
  const quote = await pricing.quote(
    unitMinor * quantity,
    FeeMode.CUSTOMER_PAYS,
    0,
    currency,
    place,
    [{ unitPriceMinor: unitMinor, quantity }],
  );
  return quote.totalMinor;
}

describe('price display resolves per market', () => {
  it('defaults: the US is all-in, India is itemised', () => {
    const policy = new PriceDisplayPolicy(undefined, undefined);
    expect(policy.modeFor({ currency: 'USD', countryCode: 'US' })).toBe('all_in');
    expect(policy.modeFor({ currency: 'USD' })).toBe('all_in');
    expect(policy.modeFor({ countryCode: 'US' })).toBe('all_in');
    expect(policy.modeFor({ currency: 'INR', countryCode: 'IN' })).toBe('itemised');
    expect(policy.modeFor({ currency: 'INR' })).toBe('itemised');
    expect(policy.modeFor({})).toBe('itemised');
    expect(MARKET_PRICE_DISPLAY_DEFAULTS).toEqual({ US: 'all_in', USD: 'all_in' });
  });

  it('the old global setting still decides every market without its own default', () => {
    // PROD sets PRICE_DISPLAY_MODE=itemised: India keeps it, the US is all-in regardless.
    const itemised = new PriceDisplayPolicy('itemised', undefined);
    expect(itemised.modeFor({ currency: 'INR', countryCode: 'IN' })).toBe('itemised');
    expect(itemised.modeFor({ currency: 'USD', countryCode: 'US' })).toBe('all_in');
    const allIn = new PriceDisplayPolicy('all_in', undefined);
    expect(allIn.modeFor({ currency: 'INR', countryCode: 'IN' })).toBe('all_in');
  });

  it('an explicit per-market setting wins, and a country wins over a currency', () => {
    const policy = new PriceDisplayPolicy('itemised', 'USD=itemised, IN=all_in, inr=itemised');
    expect(policy.modeFor({ currency: 'USD', countryCode: 'US' })).toBe('itemised');
    expect(policy.modeFor({ currency: 'INR', countryCode: 'IN' })).toBe('all_in');
    expect(policy.modeFor({ currency: 'INR' })).toBe('itemised');
  });

  it('refuses a setting it cannot read rather than guessing', () => {
    expect(() => parsePriceDisplayByMarket('USD:all_in')).toThrow(/Unreadable/);
    expect(() => parsePriceDisplayByMarket('USD=allin')).toThrow(/Unknown mode 'allin' for USD/);
    expect(() => parsePriceDisplayByMarket('USA1=all_in')).toThrow(/Unreadable/);
    expect(parsePriceDisplayByMarket('')).toEqual({});
    expect(
      () =>
        new AdvertisedPriceService(
          {} as never,
          configOf({ PRICE_DISPLAY_MODE_BY_MARKET: 'x' }) as never,
        ),
    ).toThrow();
  });

  it('AdvertisedPriceService reads the venue country as a market code', () => {
    const { advertised } = harness(FLAT_2);
    expect(advertised.modeFor('USD', 'United States')).toBe('all_in');
    expect(advertised.modeFor('USD', 'US')).toBe('all_in');
    expect(advertised.modeFor('INR', 'India')).toBe('itemised');
    expect(advertised.modeFor(null, null)).toBe('itemised');
  });
});

describe('India is unchanged', () => {
  it('advertises the face price and never reads a fee rule', async () => {
    const { advertised, prisma } = harness(FLAT_2, { PRICE_DISPLAY_MODE: 'itemised' });
    for (const price of [9_900, 19_900, 50_000, 125_000]) {
      expect(
        await advertised.forTicket(price, FeeMode.CUSTOMER_PAYS, 'INR', {
          country: 'India',
          region: 'TG',
        }),
      ).toBe(price);
    }
    expect(prisma.feeRule.findMany).not.toHaveBeenCalled();
  });
});

describe('a US ticket is advertised at its checkout total', () => {
  const rates: [string, ProcessingFeeRate][] = [
    ['FLAT 2%', FLAT_2],
    ['FLAT 2.9% + 30c', FLAT_29_30],
    ['COST_RECOVERY', COST_RECOVERY],
  ];

  it.each(rates)('%s: one ticket, all-in == checkout total, to the cent', async (_n, rate) => {
    const { advertised, pricing } = harness(rate);
    for (const price of [1_000, 2_500, 4_999, 12_000]) {
      const allIn = await advertised.forTicket(price, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE);
      expect(allIn).toBe(await checkoutTotal(pricing, price, 1));
      // And it carries both fees: never the bare face price.
      expect(allIn).toBeGreaterThan(price + 150);
    }
  });

  it('FLAT 2%: 1, 2 and 5 tickets cost exactly that many all-in prices', async () => {
    // Per-ticket booking fee and a percentage with no per-order part: the order is linear.
    const { advertised, pricing } = harness(FLAT_2);
    for (const price of [1_000, 2_500, 12_000]) {
      const allIn = (await advertised.forTicket(price, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE))!;
      for (const n of [1, 2, 5]) {
        expect(await checkoutTotal(pricing, price, n)).toBe(allIn * n);
      }
    }
  });

  it.each(rates)(
    '%s: 2 or 5 tickets never cost more per ticket than the advertised all-in price',
    async (_n, rate) => {
      // A per-order part (a fixed 30c, or the provider's fixed fee under cost recovery) is in a
      // single ticket's price once, and shared by every ticket of a bigger order - so a buyer of
      // several pays at most the advertised price each, never more (rounding: under 1 cent each).
      const { advertised, pricing } = harness(rate);
      for (const price of [1_000, 2_500, 4_999, 12_000]) {
        const allIn = (await advertised.forTicket(price, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE))!;
        for (const n of [2, 5]) {
          const total = await checkoutTotal(pricing, price, n);
          expect(total).toBeLessThanOrEqual(allIn * n + n);
          expect(total).toBeGreaterThan(price * n + 150 * n);
        }
      }
    },
  );
});

describe('the seeded US schedule (FLAT bands, once per order)', () => {
  const place = { country: 'United States', region: 'CA' };
  it.each([
    ['FLAT 2%', FLAT_2],
    ['COST_RECOVERY', COST_RECOVERY],
  ] as [string, ProcessingFeeRate][])(
    '%s: exact for one ticket, never more for 2 or 5',
    async (_n, rate) => {
      const { advertised, pricing } = harness(rate, {}, USD_SEEDED_FLAT_RULES);
      for (const price of [500, 2_500, 4_999, 12_000]) {
        const allIn = (await advertised.forTicket(price, FeeMode.CUSTOMER_PAYS, 'USD', place))!;
        expect(allIn).toBe(await checkoutTotal(pricing, price, 1, 'USD', place));
        for (const n of [2, 5]) {
          expect(await checkoutTotal(pricing, price, n, 'USD', place)).toBeLessThanOrEqual(
            allIn * n,
          );
        }
      }
      // Local stack, 2026-12-14: $25.00 -> $27.02 all-in; quotes $27.02 / $52.52 / $129.02.
      if (rate === FLAT_2) {
        expect(await advertised.forTicket(2_500, FeeMode.CUSTOMER_PAYS, 'USD', place)).toBe(2_702);
        expect(await checkoutTotal(pricing, 2_500, 2, 'USD', place)).toBe(5_252);
        expect(await checkoutTotal(pricing, 2_500, 5, 'USD', place)).toBe(12_902);
      }
    },
  );
});

describe('the display mode changes no charged amount', () => {
  it.each([FLAT_2, FLAT_29_30, COST_RECOVERY])(
    'quotes are identical under every display setting (rate %#)',
    async (rate) => {
      const envs = [
        {},
        { PRICE_DISPLAY_MODE: 'itemised' },
        { PRICE_DISPLAY_MODE: 'all_in' },
        { PRICE_DISPLAY_MODE_BY_MARKET: 'USD=itemised,INR=all_in' },
      ];
      const carts: [string, number, number, { country: string; region: string }][] = [
        ['USD', 2_500, 1, US_PLACE],
        ['USD', 2_500, 2, US_PLACE],
        ['USD', 4_999, 5, US_PLACE],
        ['INR', 49_900, 1, { country: 'India', region: 'TG' }],
        ['INR', 125_000, 5, { country: 'India', region: 'MH' }],
      ];
      for (const [currency, unit, qty, place] of carts) {
        const quotes = await Promise.all(
          envs.map(async (env) => {
            const { pricing } = harness(rate, env);
            return pricing.quote(unit * qty, FeeMode.CUSTOMER_PAYS, 0, currency, place, [
              { unitPriceMinor: unit, quantity: qty },
            ]);
          }),
        );
        for (const q of quotes.slice(1)) expect(q).toEqual(quotes[0]);
      }
    },
  );

  it('pins the charged totals the platform quoted before this change', async () => {
    // Worked by hand from the fee schedule; a display change must never move these.
    const { pricing } = harness(FLAT_2);
    // USD $25.00 + $1.50 booking fee + 2% of $26.50 ($0.53) = $27.03 each, linear.
    expect(await checkoutTotal(pricing, 2_500, 1)).toBe(2_703);
    expect(await checkoutTotal(pricing, 2_500, 2)).toBe(5_406);
    expect(await checkoutTotal(pricing, 2_500, 5)).toBe(13_515);
    // INR Rs 499 (India default bands: Rs 10) + 2% of Rs 509 (Rs 10.18) = Rs 519.18.
    expect(await checkoutTotal(pricing, 49_900, 1, 'INR', { country: 'India', region: 'TG' })).toBe(
      51_918,
    );
  });
});

describe('review fixes: the card is never below the checkout', () => {
  const seller = { eventId: 'ev1', organizationId: 'org1' };

  it('a fee band raised at runtime shows on the next card (no stale band cache)', async () => {
    for (const withPricing of [true, false]) {
      const { advertised, pricing, setRules } = harness(FLAT_2, {}, USD_RULES, { withPricing });
      const before = await advertised.forTicket(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE);
      setRules([{ ...USD_RULES[0], feeMinor: 400 }]);
      const after = await advertised.forTicket(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE);
      expect(after).toBeGreaterThan(before!);
      expect(after).toBe(await checkoutTotal(pricing, 2_500, 1));
    }
  });

  it.each([
    ['FLAT 2.9% + 30c', FLAT_29_30],
    ['COST_RECOVERY', COST_RECOVERY],
  ] as [string, ProcessingFeeRate][])(
    '%s with 8.625%% added sales tax: card == checkout total less that tax',
    async (_n, rate) => {
      // Cost recovery grosses the processing fee up on the total INCLUDING added tax, so a card
      // worked out without tax quoted a smaller fee than the checkout charged.
      const { advertised, pricing } = harness(rate, {}, USD_RULES, { taxBps: 862.5 as never });
      for (const price of [1_000, 2_500, 12_000]) {
        const card = (await advertised.forTicket(price, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE))!;
        const q = await pricing.quote(price, FeeMode.CUSTOMER_PAYS, 0, 'USD', US_PLACE, [
          { unitPriceMinor: price, quantity: 1 },
        ]);
        expect(q.taxMinor).toBeGreaterThan(0);
        expect(card).toBe(q.totalMinor - q.taxMinor);
        // Price + both fees, exactly as charged; tax is the only thing left out.
        expect(card).toBe(q.netSubtotalMinor + q.customerFeeMinor);
      }
    },
  );

  const WAIVE = (over: Partial<FeePolicyRow>): FeePolicyRow => ({
    id: 'p1',
    scope: 'EVENT',
    eventId: 'ev1',
    organizationId: 'org1',
    kind: 'WAIVE',
    currency: null,
    startsAt: new Date(0),
    endsAt: null,
    maxOrders: null,
    usedOrders: 0,
    status: 'ACTIVE',
    version: 1,
    ...over,
  });

  it('a waiver that could end before checkout is not advertised', async () => {
    const noPolicy = await harness(FLAT_2).advertised.forTicket(
      2_500,
      FeeMode.CUSTOMER_PAYS,
      'USD',
      US_PLACE,
      seller,
    );
    const nearEnd = WAIVE({ endsAt: new Date(Date.now() + POLICY_END_MARGIN_MS / 2) });
    const nearCap = WAIVE({ maxOrders: 100, usedOrders: 100 - POLICY_ORDER_MARGIN });
    for (const policy of [nearEnd, nearCap]) {
      const { advertised } = harness(FLAT_2, {}, USD_RULES, { policy });
      expect(
        await advertised.forTicket(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE, seller),
      ).toBe(noPolicy);
    }
    // A waiver well inside its limits still lowers the card, as it lowers the checkout.
    const healthy = WAIVE({ maxOrders: 100, usedOrders: 10 });
    const { advertised, pricing } = harness(FLAT_2, {}, USD_RULES, { policy: healthy });
    const card = await advertised.forTicket(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE, seller);
    expect(card).toBeLessThan(noPolicy!);
    const q = await pricing.quote(
      2_500,
      FeeMode.CUSTOMER_PAYS,
      0,
      'USD',
      US_PLACE,
      [{ unitPriceMinor: 2_500, quantity: 1 }],
      undefined,
      { context: { ...seller, at: new Date() } },
    );
    expect(card).toBe(q.totalMinor);
  });
});
