import { FeeMode } from '@eticketsgo/shared-types';
import { AdvertisedPriceService } from './advertised-price.service';
import { DEFAULT_FEE_TIERS } from './fee-calculator';
import { advertisedPriceMinor, parsePriceDisplayMode } from './price-display';
import { invalidateAdvertisedPrices } from './advertised-price-cache';

// The all-in inputs are cached for up to 30 s per process; every test starts cold.
beforeEach(() => invalidateAdvertisedPrices());

/** The reads an all-in card's quote makes: fee bands, tax rules, regulated-cinema check. */
const db = (rules: unknown[] = [], findMany = jest.fn().mockResolvedValue(rules)) => ({
  feeRule: { findMany },
  taxRule: { findMany: jest.fn().mockResolvedValue([]) },
  cinemaPricingPolicy: { findMany: jest.fn().mockResolvedValue([]) },
});

/**
 * What a LISTING advertises.
 *
 * The requirement being served is about the number a buyer sees while deciding, not the
 * breakdown they see after deciding. A platform that itemises correctly at checkout and
 * advertises a bare ticket price on the browse page has complied with nothing — so these
 * tests are about listings, and the checkout breakdown is deliberately untouched.
 */

const svc = (mode?: string, rules: unknown[] = []) =>
  new AdvertisedPriceService(
    db(rules) as never,
    { get: (key: string) => (key === 'PRICE_DISPLAY_MODE' ? mode : undefined) } as never,
  );

describe('parsePriceDisplayMode', () => {
  it('defaults to itemised', () => {
    expect(parsePriceDisplayMode(undefined)).toBe('itemised');
    expect(parsePriceDisplayMode('')).toBe('itemised');
  });

  it('refuses an unrecognised value rather than guessing', () => {
    // Defaulting would advertise the wrong price in whichever market it was set for, and
    // do it silently. A boot failure is the cheaper mistake.
    expect(() => parsePriceDisplayMode('allin')).toThrow(/Unknown PRICE_DISPLAY_MODE/);
    expect(() => parsePriceDisplayMode('ALL_IN')).toThrow();
  });
});

describe('advertisedPriceMinor', () => {
  const base = {
    basePriceMinor: 100_000,
    feeMode: FeeMode.CUSTOMER_PAYS,
    tiers: DEFAULT_FEE_TIERS,
  };

  it('leaves the face price alone in itemised mode', () => {
    expect(advertisedPriceMinor({ ...base, mode: 'itemised' })).toBe(100_000);
  });

  it('includes mandatory customer-borne fees in all_in mode', () => {
    // ₹1000 ticket + ₹20 booking fee + 2% payment fee on ₹1020 = ₹1040.40
    expect(advertisedPriceMinor({ ...base, mode: 'all_in' })).toBe(104_040);
  });

  it('excludes fees the organizer absorbs, which are not charges to the buyer', () => {
    // Including them would overstate the advertised price — the opposite failure, and just
    // as wrong.
    expect(advertisedPriceMinor({ ...base, mode: 'all_in', feeMode: FeeMode.ORGANIZER_PAYS })).toBe(
      100_000,
    );
  });

  it('includes only the buyer half under a shared fee', () => {
    const shared = advertisedPriceMinor({ ...base, mode: 'all_in', feeMode: FeeMode.SHARED });
    expect(shared).toBeGreaterThan(100_000);
    expect(shared).toBeLessThan(104_040);
  });

  it('prices ONE ticket, because that is what "from ₹X" means', () => {
    // Booking fees are tiered on order value. Advertising a per-ticket share of a
    // multi-ticket order's fee would be a number no buyer could ever be charged.
    const one = advertisedPriceMinor({ ...base, mode: 'all_in' });
    const asIfTwo = advertisedPriceMinor({ ...base, basePriceMinor: 200_000, mode: 'all_in' }) / 2;
    expect(one).not.toBe(asIfTwo);
  });

  it('leaves a free ticket at zero', () => {
    expect(advertisedPriceMinor({ ...base, basePriceMinor: 0, mode: 'all_in' })).toBe(0);
  });
});

describe('AdvertisedPriceService', () => {
  it('is a pass-through by default in India and never touches the database', async () => {
    const findMany = jest.fn();
    const service = new AdvertisedPriceService(
      { feeRule: { findMany } } as never,
      { get: () => undefined } as never,
    );
    expect(service.modeFor('INR', 'India')).toBe('itemised');
    expect(await service.forTicket(79_900, FeeMode.CUSTOMER_PAYS, 'INR')).toBe(79_900);
    // The default costs nothing on the hottest path in the product.
    expect(findMany).not.toHaveBeenCalled();
  });

  it('passes a null price through untouched', async () => {
    expect(await svc('all_in').forTicket(null, FeeMode.CUSTOMER_PAYS)).toBeNull();
  });

  it('adds the customer-borne fee in all_in mode', async () => {
    expect(await svc('all_in').forTicket(100_000, FeeMode.CUSTOMER_PAYS, 'INR')).toBe(104_040);
  });

  it('uses the configured fee rules for the currency when they exist', async () => {
    const service = svc('all_in', [{ minMinor: 0, maxMinor: null, feeMinor: 5_000 }]);
    // ₹1000 + ₹50 configured booking fee + 2% of ₹1050 = ₹1071
    expect(await service.forTicket(100_000, FeeMode.CUSTOMER_PAYS, 'INR')).toBe(107_100);
  });

  it('reads the fee rules once per cache window, none in an itemised market, and again once cleared', async () => {
    // A listing of many cards costs one read of the bands, not one per card (#785 review). An
    // administrator's change clears the cache, so a raised fee is advertised at once.
    const findMany = jest.fn().mockResolvedValue([]);
    const service = new AdvertisedPriceService(
      db([], findMany) as never,
      { get: () => undefined } as never,
    );
    for (let i = 0; i < 3; i++) await service.forTicket(50_000, FeeMode.CUSTOMER_PAYS, 'INR');
    expect(findMany).not.toHaveBeenCalled();
    for (const price of [5_000, 6_000, 7_000]) {
      await service.forTicket(price, FeeMode.CUSTOMER_PAYS, 'USD');
    }
    expect(findMany).toHaveBeenCalledTimes(1);
    invalidateAdvertisedPrices();
    await service.forTicket(5_000, FeeMode.CUSTOMER_PAYS, 'USD');
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('quotes the bands of the venue, not every band in the currency', async () => {
    /*
      ── THE CARD AND THE CHECKOUT MUST AGREE ─────────────────────────────────────────
      This loader ignored where the sale happens, so a card added up every band configured
      for the currency while the checkout used only the bands scoped to the venue. One
      state-scoped band was enough to advertise one fee and charge another.
    */
    const rules = [
      { minMinor: 0, maxMinor: null, feeMinor: 5_000, country: 'India', region: '*' },
      { minMinor: 0, maxMinor: null, feeMinor: 100, country: 'India', region: 'TG' },
    ];
    const service = svc('all_in', rules);
    // In Telangana the capped band applies: ₹1000 + ₹1 + 2% = ₹1020.42.
    expect(
      await service.forTicket(100_000, FeeMode.CUSTOMER_PAYS, 'INR', {
        country: 'India',
        region: 'TG',
      }),
    ).toBe(102_102);
    // Everywhere else in India, the national band: ₹1000 + ₹50 + 2% = ₹1071.
    expect(
      await service.forTicket(100_000, FeeMode.CUSTOMER_PAYS, 'INR', {
        country: 'India',
        region: 'MH',
      }),
    ).toBe(107_100);
  });

  it('refuses to construct on an unrecognised mode', () => {
    expect(() => svc('all-in')).toThrow(/Unknown PRICE_DISPLAY_MODE/);
  });
});
