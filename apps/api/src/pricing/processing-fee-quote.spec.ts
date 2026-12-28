import { FeeMode } from '@eticketsgo/shared-types';
import { PricingService, buyerFees } from './pricing.service';
import { ProcessingFeeSettingsService } from './processing-fee-settings.service';
import type { FeePolicyRow } from './fee-policy';
import { providerCostMinor, type ProviderCostRate } from './processing-cost';

const STRIPE: ProviderCostRate = {
  model: 'stripe',
  percentBps: 290,
  fixedMinor: 30,
  taxOnFeeBps: 0,
};

/**
 * Checkout (`PricingService.quote`) prices the processing fee at the MARKET's stored rate, read
 * fresh on every quote; a re-price of an existing booking uses the rate passed to it (its
 * snapshot); and the quote's fee version changes when the rate does, so a booking made from a
 * quote shown before a rate change is refused rather than charged a fee the buyer did not see.
 */

const band = (currency: string, feeMinor: number) => [
  {
    id: `${currency}-1`,
    minMinor: 0,
    maxMinor: null,
    feeMinor,
    feeType: 'FLAT',
    country: '*',
    region: '*',
    active: true,
  },
];

function harness(
  settings: Record<
    string,
    { percentBps: number; fixedMinor: number; mode?: string } & Record<string, unknown>
  >,
) {
  const prisma = {
    feeRule: {
      findMany: jest.fn(async ({ where }: { where: { currency: string } }) =>
        band(where.currency, where.currency === 'USD' ? 99 : 1_000),
      ),
    },
    processingFeeSetting: {
      findUnique: jest.fn(
        async ({ where }: { where: { currency: string } }) => settings[where.currency] ?? null,
      ),
    },
  };
  const tax = {
    quote: jest.fn().mockResolvedValue({ taxLines: [], taxMinor: 0, taxAddedMinor: 0 }),
  };
  const waiver: FeePolicyRow = {
    id: 'w',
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
  };
  const resolver = { resolve: jest.fn().mockResolvedValue(waiver) };
  const pricing = new PricingService(
    prisma as never,
    tax as never,
    { get: () => undefined } as never,
    resolver as never,
    new ProcessingFeeSettingsService(prisma as never),
  );
  const quote = (
    currency: string,
    opts: {
      subtotal?: number;
      waive?: boolean;
      rate?: { percentBps: number; fixedMinor: number };
    } = {},
  ) =>
    pricing.quote(
      opts.subtotal ?? 1_000,
      FeeMode.CUSTOMER_PAYS,
      0,
      currency,
      {},
      [{ unitPriceMinor: opts.subtotal ?? 1_000, quantity: 1 }],
      undefined,
      opts.waive
        ? { context: { eventId: 'ev1', organizationId: 'org1', at: new Date() } }
        : undefined,
      opts.rate,
    );
  return { prisma, quote, settings, tax };
}

describe('PricingService.quote and the per-market processing fee', () => {
  it('prices each market at its own stored rate', async () => {
    const h = harness({
      INR: { percentBps: 250, fixedMinor: 0 },
      USD: { percentBps: 300, fixedMinor: 30 },
    });
    const usd = await h.quote('USD'); // $10 + 99c: 3% of 10.99 -> 33 + 30
    expect([usd.paymentFeeMinor, usd.totalMinor]).toEqual([63, 1_162]);
    expect(usd.paymentFeeRate).toEqual({ percentBps: 300, fixedMinor: 30 });
    const inr = await h.quote('INR', { subtotal: 10_000 }); // Rs 100 + Rs 10: 2.5% = Rs 2.75
    expect([inr.paymentFeeMinor, inr.totalMinor]).toEqual([275, 11_275]);
  });

  it('a market with no stored row is priced at the default 2%, no fixed part', async () => {
    const h = harness({});
    const usd = await h.quote('USD');
    expect([usd.paymentFeeMinor, usd.paymentFeeRate]).toEqual([
      22,
      { percentBps: 200, fixedMinor: 0 },
    ]);
  });

  it('reads the rate on every quote (a change applies to the next booking, never cached)', async () => {
    const h = harness({ USD: { percentBps: 200, fixedMinor: 0 } });
    expect((await h.quote('USD')).paymentFeeMinor).toBe(22);
    h.settings.USD = { percentBps: 300, fixedMinor: 30 };
    expect((await h.quote('USD')).paymentFeeMinor).toBe(63);
  });

  it('a re-price at a pinned rate ignores the live one (the booking snapshot wins)', async () => {
    const h = harness({ USD: { percentBps: 300, fixedMinor: 30 } });
    const pinned = await h.quote('USD', { rate: { percentBps: 200, fixedMinor: 0 } });
    expect([pinned.paymentFeeMinor, pinned.paymentFeeRate]).toEqual([
      22,
      { percentBps: 200, fixedMinor: 0 },
    ]);
  });

  it('a WAIVE policy removes the booking fee but the processing fee is still charged', async () => {
    const h = harness({ USD: { percentBps: 300, fixedMinor: 30 } });
    const q = await h.quote('USD', { waive: true });
    expect(q.appliedFeePolicy?.kind).toBe('WAIVE');
    expect([q.bookingFeeMinor, q.paymentFeeMinor, q.totalMinor]).toEqual([0, 60, 1_060]);
  });

  it('the fee version is unchanged at the default rate and changes with any other rate', async () => {
    const h = harness({});
    const atDefault = (await h.quote('USD')).feeScheduleVersion;
    h.settings.USD = { percentBps: 200, fixedMinor: 0 }; // the seeded row: same version
    expect((await h.quote('USD')).feeScheduleVersion).toBe(atDefault);
    h.settings.USD = { percentBps: 300, fixedMinor: 30 };
    const changed = (await h.quote('USD')).feeScheduleVersion;
    expect(changed).not.toBe(atDefault);
    h.settings.USD = { percentBps: 300, fixedMinor: 31 };
    expect((await h.quote('USD')).feeScheduleVersion).not.toBe(changed);
  });

  it('the buyer view keeps the rate but not the internal version', async () => {
    const h = harness({ USD: { percentBps: 300, fixedMinor: 30 } });
    const view = buyerFees(await h.quote('USD')) as unknown as Record<string, unknown>;
    expect(view.paymentFeeRate).toEqual({ percentBps: 300, fixedMinor: 30 });
    expect(view.feeScheduleVersion).toBeUndefined();
  });

  it('a free order pays nothing, whatever the rate', async () => {
    const h = harness({ USD: { percentBps: 300, fixedMinor: 30 } });
    const q = await h.quote('USD', { subtotal: 0 });
    expect([q.bookingFeeMinor, q.paymentFeeMinor, q.totalMinor]).toEqual([0, 0, 0]);
  });
});

describe('PricingService.quote in COST_RECOVERY', () => {
  const costRecovery = {
    percentBps: 200,
    fixedMinor: 0,
    mode: 'COST_RECOVERY',
    providerPercentBps: 290,
    providerFixedMinor: 30,
    providerTaxOnFeeBps: 0,
  };

  it('charges exactly the provider cost on the total, and snapshots the provider rates', async () => {
    const h = harness({ USD: costRecovery });
    const q = await h.quote('USD'); // $10 + 99c booking fee; Stripe on $11.63 is 64c
    expect([q.paymentFeeMinor, q.totalMinor]).toEqual([64, 1_163]);
    expect(providerCostMinor(q.totalMinor, STRIPE)).toBe(q.paymentFeeMinor);
    expect(q.paymentFeeRate).toEqual({
      percentBps: 200,
      fixedMinor: 0,
      mode: 'COST_RECOVERY',
      provider: STRIPE,
    });
  });

  it('a market switched to COST_RECOVERY gets a new fee version (old quotes are refused)', async () => {
    const h = harness({ USD: { percentBps: 200, fixedMinor: 0 } });
    const before = (await h.quote('USD')).feeScheduleVersion;
    h.settings.USD = costRecovery;
    expect((await h.quote('USD')).feeScheduleVersion).not.toBe(before);
  });

  it('a FLAT row with provider rates stored prices FLAT (the deploy state)', async () => {
    const h = harness({ USD: { ...costRecovery, mode: 'FLAT' } });
    expect((await h.quote('USD')).paymentFeeMinor).toBe(22);
  });

  it('tax added on top of the fees is part of the total the fee covers', async () => {
    const h = harness({ USD: costRecovery });
    // A sales tax of 8.88% on everything the buyer pays, fees included.
    h.tax.quote.mockImplementation(
      async (r: { netSubtotalMinor: number; customerFeeMinor: number }) => {
        const t = Math.round(((r.netSubtotalMinor + r.customerFeeMinor) * 888) / 10_000);
        return { taxLines: [], taxMinor: t, taxAddedMinor: t };
      },
    );
    const q = await h.quote('USD');
    expect(q.taxMinor).toBeGreaterThan(0);
    expect(q.paymentFeeMinor).toBe(providerCostMinor(q.totalMinor, STRIPE));
    // One cent less would not cover the cost on the total it would then make.
    const lessTotal =
      1_099 + q.paymentFeeMinor - 1 + Math.round(((1_099 + q.paymentFeeMinor - 1) * 888) / 10_000);
    expect(q.paymentFeeMinor - 1).toBeLessThan(providerCostMinor(lessTotal, STRIPE));
  });

  it('WAIVE: no booking fee, and the processing fee is the cost on the tickets alone', async () => {
    const h = harness({ USD: costRecovery });
    const q = await h.quote('USD', { waive: true });
    expect([q.bookingFeeMinor, q.paymentFeeMinor, q.totalMinor]).toEqual([0, 61, 1_061]);
  });

  it('a free order pays nothing', async () => {
    const h = harness({ USD: costRecovery });
    const q = await h.quote('USD', { subtotal: 0 });
    expect([q.paymentFeeMinor, q.totalMinor]).toEqual([0, 0]);
  });

  it('INR at Razorpay rates with GST on its fee', async () => {
    const h = harness({
      INR: {
        ...costRecovery,
        providerPercentBps: 200,
        providerFixedMinor: 0,
        providerTaxOnFeeBps: 1800,
      },
    });
    const q = await h.quote('INR', { subtotal: 20_000 }); // Rs 200 + Rs 10 band
    const rzp = { model: 'razorpay' as const, percentBps: 200, fixedMinor: 0, taxOnFeeBps: 1800 };
    expect(q.paymentFeeMinor).toBe(providerCostMinor(q.totalMinor, rzp));
    expect(q.paymentFeeMinor - 1).toBeLessThan(providerCostMinor(q.totalMinor - 1, rzp));
  });
});
