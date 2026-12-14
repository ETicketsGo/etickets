import { Logger } from '@nestjs/common';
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
import { selectFeePolicy, type FeePolicyRow } from './fee-policy';
import {
  cardQuoteInputs,
  POLICY_END_MARGIN_MS,
  POLICY_ORDER_MARGIN,
} from './advertised-price.service';
import { invalidateAdvertisedPrices } from './advertised-price-cache';
import { ManualTaxProvider } from '../tax/providers/manual-tax.provider';
import { saleTaxPlace, taxAdmissionLines } from '../bookings/sale-tax-place';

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

/** An ungrouped US sales tax ADDED on tickets and fees (exclusive), as a US state levies it. */
const salesTaxRule = (rateBasisPoints: number) => ({
  id: 'tax-us',
  label: 'Sales tax',
  rateBasisPoints,
  appliesTo: 'TICKETS_AND_FEES',
  country: '*',
  region: '*',
  currency: 'USD',
  priority: 10,
  active: true,
  effectiveFrom: null,
  effectiveTo: null,
  taxGroup: '',
  category: '*',
  minUnitMinor: null,
  maxUnitMinor: null,
  inclusive: false,
  split: 'NONE',
});

/**
 * Admission tax that depends on WHAT the ticket is (a grouped, per-category rule): a concert
 * and a sports fixture are taxed differently, and a ticket with no category is refused.
 */
const admissionTaxRules = [
  {
    ...salesTaxRule(1_000),
    id: 'tax-concert',
    taxGroup: 'ADMISSION',
    category: 'CONCERT',
    appliesTo: 'TICKETS',
  },
  {
    ...salesTaxRule(400),
    id: 'tax-sports',
    taxGroup: 'ADMISSION',
    category: 'SPORTS',
    appliesTo: 'TICKETS',
  },
];

function harness(
  rate: ProcessingFeeRate,
  env: Record<string, string | undefined> = {},
  usdRules: unknown[] = USD_RULES,
  opts: {
    taxRules?: unknown[];
    policy?: FeePolicyRow | null;
    /** ACTIVE cinema pricing policies, by the country they name. */
    cinemaPolicies?: string[];
  } = {},
) {
  // A harness is a new state of the database: start from a cold advertised-price cache.
  invalidateAdvertisedPrices();
  let rules = usdRules;
  const prisma = {
    feeRule: {
      findMany: jest.fn(async ({ where }: { where: { currency: string } }) =>
        where.currency === 'USD' ? rules : [],
      ),
    },
    taxRule: { findMany: jest.fn(async () => opts.taxRules ?? []) },
    cinemaPricingPolicy: {
      findMany: jest.fn(async () =>
        (opts.cinemaPolicies ?? []).map((country) => ({ country, status: 'ACTIVE' })),
      ),
    },
  };
  const fees = { rateFor: jest.fn(async () => rate), cachedRateFor: async () => rate };
  // The checkout rates tax with the manual provider over the same rows the card reads.
  const tax = new ManualTaxProvider(prisma as never);
  const policies = opts.policy ? [opts.policy] : [];
  const resolver =
    opts.policy === undefined
      ? undefined
      : {
          allActive: jest.fn(async () => policies),
          resolve: jest.fn(async (currency: string, ctx: Parameters<typeof selectFeePolicy>[2]) =>
            selectFeePolicy(policies, currency, ctx),
          ),
        };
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
  );
  const setRules = (next: unknown[]) => {
    rules = next;
  };
  return { advertised, pricing, prisma, fees, setRules };
}

const US_PLACE = { country: 'US', region: 'CA' };
/**
 * A US card with no honest all-in figure (#785 phase 2): NO number at all. Never the face price
 * marked "+ fees", which owner ruled out as a fallback, and which an app build that predates the
 * all-in fields would show as if it were the price.
 */
const WITHHELD = { priceMinor: null, includesFees: false, withheld: true };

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

  it('a fee band raised by an administrator shows on the next card (the write clears the cache)', async () => {
    const { advertised, pricing, setRules } = harness(FLAT_2);
    const before = await advertised.forTicket(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE);
    setRules([{ ...USD_RULES[0], feeMinor: 400 }]);
    // What every fee-rule, schedule, rate, policy and tax-rule writer calls after its write.
    invalidateAdvertisedPrices();
    const after = await advertised.forTicket(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE);
    expect(after).toBeGreaterThan(before!);
    expect(after).toBe(await checkoutTotal(pricing, 2_500, 1));
  });

  it.each([
    ['FLAT 2.9% + 30c', FLAT_29_30],
    ['COST_RECOVERY', COST_RECOVERY],
  ] as [string, ProcessingFeeRate][])(
    '%s with 8.63%% added sales tax: card == checkout total less that tax',
    async (_n, rate) => {
      // Cost recovery grosses the processing fee up on the total INCLUDING added tax, so a card
      // worked out without tax quoted a smaller fee than the checkout charged.
      const { advertised, pricing } = harness(rate, {}, USD_RULES, {
        taxRules: [salesTaxRule(863)],
      });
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

describe('round 3: the card quotes what the ticket IS, and fails closed', () => {
  const seller = { eventId: 'ev-us', organizationId: 'org-us' };
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it.each([
    ['FLAT 2.9% + 30c', FLAT_29_30],
    ['COST_RECOVERY', COST_RECOVERY],
  ] as [string, ProcessingFeeRate][])(
    "%s: a per-category admission tax - each category's card == its checkout less added tax",
    async (_n, rate) => {
      const { advertised, pricing } = harness(rate, {}, USD_RULES, {
        taxRules: admissionTaxRules,
      });
      const cards: Record<string, number> = {};
      for (const category of ['CONCERT', 'SPORTS']) {
        const card = await advertised.listingPrice(
          2_500,
          FeeMode.CUSTOMER_PAYS,
          'USD',
          US_PLACE,
          seller,
          { taxCategory: category },
        );
        // The checkout's own admission lines, built the way BookingsService builds them.
        const q = await pricing.quote(
          2_500,
          FeeMode.CUSTOMER_PAYS,
          0,
          'USD',
          US_PLACE,
          taxAdmissionLines([{ unitPriceMinor: 2_500, quantity: 1, taxCategory: category }]),
        );
        expect(q.taxMinor).toBeGreaterThan(0);
        expect(card).toEqual({
          priceMinor: q.totalMinor - q.taxMinor,
          includesFees: true,
          withheld: false,
        });
        cards[category] = card.priceMinor!;
      }
      if (rate === COST_RECOVERY) {
        // The gross-up covers the tax too, so the category moves the card - which is why it
        // must be the ticket's own category, not none.
        expect(cards.CONCERT).toBeGreaterThan(cards.SPORTS);
      }
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('a ticket the tax rules cannot rate shows no price (withheld), and the warning names the event', async () => {
    const { advertised } = harness(FLAT_2, {}, USD_RULES, { taxRules: admissionTaxRules });
    // No category: the checkout refuses this sale (TAX_CLASSIFICATION_MISSING).
    const card = await advertised.listingPrice(
      2_500,
      FeeMode.CUSTOMER_PAYS,
      'USD',
      US_PLACE,
      seller,
    );
    expect(card).toEqual(WITHHELD);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ev-us'));
  });

  it('any failure inside the quote (a database error) fails closed, and is not remembered', async () => {
    const { advertised, prisma } = harness(FLAT_2);
    prisma.feeRule.findMany.mockRejectedValueOnce(new Error('connection reset'));
    await expect(
      advertised.listingPrice(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE, seller),
    ).resolves.toEqual(WITHHELD);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ev-us'));
    // The next card asks again and gets the honest figure.
    await expect(
      advertised.listingPrice(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE, seller),
    ).resolves.toEqual({ priceMinor: 2_703, includesFees: true, withheld: false });
  });

  it('a failing processing-rate or fee-policy read fails closed too (nothing outside the guard)', async () => {
    const a = harness(FLAT_2);
    a.fees.rateFor.mockRejectedValueOnce(new Error('rate read failed'));
    expect(
      await a.advertised.listingPrice(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE, seller),
    ).toEqual(WITHHELD);
    const b = harness(FLAT_2, {}, USD_RULES, { policy: null });
    (
      b.advertised as unknown as { feePolicies: { allActive: jest.Mock } }
    ).feePolicies.allActive.mockRejectedValueOnce(new Error('policy read failed'));
    expect(
      await b.advertised.listingPrice(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE, seller),
    ).toEqual(WITHHELD);
  });

  it('an external tax provider is never called from a card: the card shows no price', async () => {
    const { advertised, prisma } = harness(COST_RECOVERY, { TAX_PROVIDER: 'external' });
    expect(
      await advertised.listingPrice(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE, seller),
    ).toEqual(WITHHELD);
    expect(prisma.taxRule.findMany).not.toHaveBeenCalled();
  });

  it('an active cinema pricing policy in the market degrades the card (its effect is not modelled)', async () => {
    // Matched as the checkout matches (case-insensitive, or '*'), and across the spellings of
    // the market, so a policy stored as "United States" still covers a venue stored as "US".
    for (const country of ['*', 'us', 'United States', 'UNITED STATES']) {
      const { advertised } = harness(FLAT_2, {}, USD_RULES, { cinemaPolicies: [country] });
      expect(
        await advertised.listingPrice(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE, seller),
      ).toEqual(WITHHELD);
    }
    // A policy for another country leaves a US card all-in.
    const { advertised } = harness(FLAT_2, {}, USD_RULES, { cinemaPolicies: ['India'] });
    expect(
      await advertised.listingPrice(2_500, FeeMode.CUSTOMER_PAYS, 'USD', US_PLACE, seller),
    ).toEqual({ priceMinor: 2_703, includesFees: true, withheld: false });
  });

  it('a venue with no region or country is priced where the checkout prices it (saleTaxPlace)', async () => {
    // A national US band and a dearer California band. The venue has no region on file; the
    // checkout falls back to the organizer's registered region (CA), so the card must too.
    const bands = [
      { minMinor: 0, maxMinor: null, feeMinor: 99, country: 'United States', region: '*' },
      { minMinor: 0, maxMinor: null, feeMinor: 300, country: 'United States', region: 'CA' },
    ];
    const organization = { registeredCountry: 'United States', registeredRegion: 'CA' };
    const events = [
      { venue: { country: 'United States', region: null }, organization },
      { venue: { country: null, region: null }, organization },
      { venue: null, organization },
    ];
    for (const shape of events) {
      const { advertised, pricing } = harness(FLAT_2, {}, bands);
      const event = { id: 'ev-us', organizationId: 'org-us', taxCategory: null, ...shape };
      const q = cardQuoteInputs(event, null);
      const card = await advertised.listingPrice(
        2_500,
        FeeMode.CUSTOMER_PAYS,
        'USD',
        q.place,
        q.seller,
        q.facts,
      );
      // The checkout's own derivation, as BookingsService calls it.
      const checkout = await pricing.quote(
        2_500,
        FeeMode.CUSTOMER_PAYS,
        0,
        'USD',
        saleTaxPlace(event, null, new Date()),
        taxAdmissionLines([{ unitPriceMinor: 2_500, quantity: 1, taxCategory: null }]),
      );
      expect(checkout.bookingFeeMinor).toBe(300);
      expect(card).toEqual({
        priceMinor: checkout.totalMinor,
        includesFees: true,
        withheld: false,
      });
      expect(q.facts.supplierRegion).toBe('CA');
    }
  });

  it('India never quotes, never reads, and is never withheld', async () => {
    const { advertised, prisma } = harness(FLAT_2);
    expect(
      await advertised.listingPrice(49_900, FeeMode.CUSTOMER_PAYS, 'INR', { country: 'India' }),
    ).toEqual({ priceMinor: 49_900, includesFees: false, withheld: false });
    expect(prisma.feeRule.findMany).not.toHaveBeenCalled();
    expect(prisma.cinemaPricingPolicy.findMany).not.toHaveBeenCalled();
  });

  it('many cards cost one read of each input; the same ticket is quoted once', async () => {
    const { advertised, prisma, fees } = harness(FLAT_2, {}, USD_RULES, { policy: null });
    const resolver = (advertised as unknown as { feePolicies: { allActive: jest.Mock } })
      .feePolicies;
    await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        advertised.listingPrice(
          1_000 + i * 100,
          FeeMode.CUSTOMER_PAYS,
          'USD',
          US_PLACE,
          { eventId: `ev${i}`, organizationId: 'org' },
          { taxCategory: null },
        ),
      ),
    );
    expect(prisma.feeRule.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.taxRule.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.cinemaPricingPolicy.findMany).toHaveBeenCalledTimes(1);
    expect(fees.rateFor).toHaveBeenCalledTimes(1);
    expect(resolver.allActive).toHaveBeenCalledTimes(1);
  });
});
