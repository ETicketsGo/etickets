import { FeeMode } from '@eticketsgo/shared-types';
import { PricingService, buyerFees } from './pricing.service';
import { ProcessingFeeSettingsService } from './processing-fee-settings.service';
import type { FeePolicyRow } from './fee-policy';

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

function harness(settings: Record<string, { percentBps: number; fixedMinor: number }>) {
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
  return { prisma, quote, settings };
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
