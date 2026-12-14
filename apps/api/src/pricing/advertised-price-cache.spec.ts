import {
  ADVERTISED_PRICE_TTL_MS,
  advertisedCacheSize,
  cachedAdvertised,
  invalidateAdvertisedPrices,
} from './advertised-price-cache';
import { TaxRulesService } from '../admin/tax-rules.service';
import { CinemaPricingPoliciesService } from '../admin/cinema-pricing-policies.service';

/**
 * The advertised-price cache (#785 review, round 3): at most 30 s old, one load shared by
 * concurrent callers, failures never kept, and cleared by the writers of what it holds.
 */

beforeEach(() => invalidateAdvertisedPrices());

describe('advertised-price cache', () => {
  it('serves one load to concurrent callers and expires within 30 s', async () => {
    expect(ADVERTISED_PRICE_TTL_MS).toBeLessThanOrEqual(30_000);
    const load = jest.fn(async () => 'v1');
    const t0 = 1_000_000;
    const [a, b] = await Promise.all([
      cachedAdvertised('k', load, t0),
      cachedAdvertised('k', load, t0 + 5),
    ]);
    expect([a, b]).toEqual(['v1', 'v1']);
    expect(load).toHaveBeenCalledTimes(1);
    await cachedAdvertised('k', load, t0 + ADVERTISED_PRICE_TTL_MS - 1);
    expect(load).toHaveBeenCalledTimes(1);
    await cachedAdvertised('k', load, t0 + ADVERTISED_PRICE_TTL_MS);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failure', async () => {
    const load = jest
      .fn<Promise<string>, []>()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce('ok');
    await expect(cachedAdvertised('k', load)).rejects.toThrow('db down');
    await expect(cachedAdvertised('k', load)).resolves.toBe('ok');
  });

  it('is cleared when an administrator deletes a tax rule or disables a cinema policy', async () => {
    const audit = { record: jest.fn(async () => undefined) };

    await cachedAdvertised('k', async () => 1);
    expect(advertisedCacheSize()).toBe(1);
    const taxRules = new TaxRulesService(
      {
        taxRule: {
          findUnique: jest.fn(async () => ({
            id: 't1',
            active: false,
            label: 'x',
            rateBasisPoints: 1,
          })),
          delete: jest.fn(async () => ({})),
        },
      } as never,
      audit as never,
    );
    await taxRules.remove('admin', 't1');
    expect(advertisedCacheSize()).toBe(0);

    await cachedAdvertised('k', async () => 1);
    const cinema = new CinemaPricingPoliciesService(
      {
        cinemaPricingPolicy: {
          findUnique: jest.fn(async () => ({ id: 'c1', status: 'ACTIVE' })),
          update: jest.fn(async () => ({ id: 'c1', status: 'DISABLED' })),
        },
      } as never,
      audit as never,
    );
    await cinema.disable('admin', 'c1');
    expect(advertisedCacheSize()).toBe(0);
  });
});
