import type { ProcessingFeeLookup } from '../provider/payment-provider.interface';
import { PROVIDER_RATES, estimateProcessingFee, rateFor } from './processing-fee-rates';
import { resolveProviderCosts, type ProviderCostBooking } from './provider-cost';

const known = (feeMinor: number, currency: string): ProcessingFeeLookup => ({
  kind: 'KNOWN',
  feeMinor,
  taxMinor: 0,
  currency,
  source: 'test',
});

type PaymentOver = Partial<NonNullable<ProviderCostBooking['payment']>>;
const booking = (
  over: Partial<Omit<ProviderCostBooking, 'payment'>> & { payment?: PaymentOver | null } = {},
): ProviderCostBooking => {
  const { payment, ...rest } = over;
  const base: ProviderCostBooking = {
    paymentMethod: 'ONLINE',
    totalMinor: 10_000,
    currency: 'INR',
    payment: {
      provider: 'razorpay',
      providerRef: 'pay_1',
      processingFeeMinor: null,
      currency: 'INR',
      amountMinor: 10_000,
    },
    ...rest,
  };
  if (payment === null) return { ...base, payment: null };
  return { ...base, payment: { ...base.payment!, ...(payment ?? {}) } };
};

describe('published processing rates (estimates only)', () => {
  it('Razorpay India: 2% plus 18% GST on that fee', () => {
    // Rs 100: Rs 2.00 fee + Rs 0.36 GST.
    expect(
      estimateProcessingFee({ provider: 'razorpay', currency: 'INR', amountMinor: 10_000 }),
    ).toEqual({
      feeMinor: 236,
      rate: 'razorpay',
    });
    // Rs 4,999.99: 9,999.98 -> 10,000 paise fee, 1,800 GST.
    expect(
      estimateProcessingFee({ provider: 'razorpay', currency: 'INR', amountMinor: 499_999 })
        .feeMinor,
    ).toBe(11_800);
  });

  it('Stripe US standard card: 2.9% + 30c', () => {
    // $10: 29c + 30c. The QA ticket that previewed 22c (the buyer fee) was charged 63c.
    expect(
      estimateProcessingFee({ provider: 'stripe', currency: 'USD', amountMinor: 1_000 }),
    ).toEqual({
      feeMinor: 59,
      rate: 'stripe',
    });
    expect(
      estimateProcessingFee({ provider: 'stripe', currency: 'USD', amountMinor: 5_300 }).feeMinor,
    ).toBe(184);
  });

  it('free and test-gateway payments cost nothing', () => {
    expect(
      estimateProcessingFee({ provider: 'stripe', currency: 'USD', amountMinor: 0 }).feeMinor,
    ).toBe(0);
    expect(
      estimateProcessingFee({ provider: 'mock', currency: 'USD', amountMinor: 5_000 }),
    ).toEqual({
      feeMinor: 0,
      rate: null,
    });
  });

  it('an unknown provider is rated by currency, as checkout routes it', () => {
    expect(rateFor(null, 'INR')).toBe('razorpay');
    expect(rateFor(undefined, 'usd')).toBe('stripe');
    expect(rateFor('paypal', 'CAD')).toBe('stripe');
  });

  it('every rate has a short ASCII label for the screen', () => {
    for (const r of Object.values(PROVIDER_RATES)) {
      expect(r.label).toMatch(/^[\x20-\x7e]{1,40}$/);
    }
  });
});

describe('provider cost of each booking for the cancel preview', () => {
  it('uses the recorded actual fee without asking anybody', async () => {
    const lookup = jest.fn();
    const [c] = await resolveProviderCosts(
      [booking({ payment: { processingFeeMinor: 241 } })],
      lookup,
    );
    expect(c).toEqual({ amountMinor: 241, kind: 'RECORDED' });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('else looks the fee up (read only) and shows it as looked up', async () => {
    const lookup = jest.fn().mockResolvedValue(known(63, 'usd'));
    const [c] = await resolveProviderCosts(
      [
        booking({
          currency: 'USD',
          totalMinor: 1_000,
          payment: { provider: 'stripe', providerRef: 'pi_1', currency: 'USD', amountMinor: 1_000 },
        }),
      ],
      lookup,
    );
    expect(c).toEqual({ amountMinor: 63, kind: 'LOOKED_UP' });
    expect(lookup).toHaveBeenCalledWith('pi_1', 'stripe');
  });

  it('else estimates at the published rate: provider failed, not known yet, or too slow', async () => {
    const failing = jest.fn().mockRejectedValue(new Error('down'));
    const notYet = jest.fn().mockResolvedValue({ kind: 'NOT_YET', reason: 'x' });
    const slow = jest.fn().mockReturnValue(new Promise(() => undefined));
    for (const lookup of [failing, notYet]) {
      expect((await resolveProviderCosts([booking()], lookup))[0]).toEqual({
        amountMinor: 236,
        kind: 'ESTIMATED',
        rate: 'razorpay',
      });
    }
    const started = Date.now();
    expect((await resolveProviderCosts([booking()], slow, { timeoutMs: 50 }))[0]).toMatchObject({
      kind: 'ESTIMATED',
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('refuses a fee in another currency than the booking: estimated instead', async () => {
    const lookup = jest.fn().mockResolvedValue(known(80, 'USD'));
    expect((await resolveProviderCosts([booking()], lookup))[0]).toMatchObject({
      kind: 'ESTIMATED',
      amountMinor: 236,
    });
    // A recorded fee on a payment in another currency is not this booking's either.
    expect(
      (
        await resolveProviderCosts([
          booking({ payment: { processingFeeMinor: 99, currency: 'USD' } }),
        ])
      )[0],
    ).toMatchObject({ kind: 'ESTIMATED' });
  });

  it('cash and free bookings cost nothing and are not charged; the test gateway is a known zero', async () => {
    const lookup = jest.fn();
    const costs = await resolveProviderCosts(
      [
        booking({ paymentMethod: 'CASH' }),
        booking({ totalMinor: 0 }),
        booking({ payment: { provider: 'mock', providerRef: 'mock_pi_1' } }),
      ],
      lookup,
    );
    expect(costs).toEqual([null, null, { amountMinor: 0, kind: 'NO_FEE' }]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('never uses the buyer payment fee, even when it is the only figure on the booking', async () => {
    const withBuyerFee = { ...booking({ payment: null }), paymentFeeMinor: 22 };
    expect((await resolveProviderCosts([withBuyerFee]))[0]).toEqual({
      amountMinor: 236,
      kind: 'ESTIMATED',
      rate: 'razorpay',
    });
  });

  it('asks the provider at most maxLookups times per preview; the rest are estimated', async () => {
    const lookup = jest.fn().mockResolvedValue(known(240, 'INR'));
    const costs = await resolveProviderCosts(
      Array.from({ length: 5 }, (_, i) => booking({ payment: { providerRef: `pay_${i}` } })),
      lookup,
      { maxLookups: 2 },
    );
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(costs.map((c) => c!.kind)).toEqual([
      'LOOKED_UP',
      'LOOKED_UP',
      'ESTIMATED',
      'ESTIMATED',
      'ESTIMATED',
    ]);
  });

  it('without a lookup (or a reference to look up), unrecorded fees are estimated', async () => {
    expect((await resolveProviderCosts([booking()]))[0]).toMatchObject({ kind: 'ESTIMATED' });
    const lookup = jest.fn();
    expect(
      (await resolveProviderCosts([booking({ payment: { providerRef: null } })], lookup))[0],
    ).toMatchObject({ kind: 'ESTIMATED' });
    expect(lookup).not.toHaveBeenCalled();
  });
});
