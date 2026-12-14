import { FeeMode } from '@eticketsgo/shared-types';
import { calculateFees, type ProcessingFeeRate } from './fee-calculator';
import { calculateFeesWithPolicy, type FeePolicyRow } from './fee-policy';
import {
  costRecoveryFeeMinor,
  providerCostMinor,
  providerCostParts,
  type ProviderCostRate,
} from './processing-cost';
import {
  bookingProcessingRate,
  bookingProcessingSnapshot,
  isDefaultProcessingRate,
} from './processing-fee-settings.service';
import { feeVersion } from './pricing.service';

/**
 * Cost recovery: the processing fee is the payment provider's cost on what the buyer is charged,
 * and not one minor unit more. The provider models are calibrated against fees the providers
 * actually recorded on QA payments, and the fee is proven to be the LEAST that covers the cost.
 */

const RAZORPAY: ProviderCostRate = {
  model: 'razorpay',
  percentBps: 200,
  fixedMinor: 0,
  taxOnFeeBps: 1800,
};
const STRIPE: ProviderCostRate = {
  model: 'stripe',
  percentBps: 290,
  fixedMinor: 30,
  taxOnFeeBps: 0,
};

describe('providerCost: calibrated against recorded QA payments', () => {
  /*
    Razorpay test-mode payments, 2026-12 (amount, fee with GST, GST part), as Razorpay itself
    stated them on payment.captured. Domestic netbanking and wallet at 2% + 18% GST; the fee is
    rounded UP to a paisa and the GST is CGST + SGST, each rounded half up.
  */
  const razorpay: [number, number, number][] = [
    [10_000, 236, 36],
    [100_000, 2_360, 360],
    [103_326, 2_439, 372],
    [103_428, 2_441, 372],
    [103_960, 2_454, 374],
    [103_961, 2_454, 374],
    [104_768, 2_474, 378],
    [105_570, 2_492, 380],
    [10_710, 253, 38],
    [124_236, 2_933, 448],
    [15_000, 354, 54],
    [154_938, 3_657, 558],
    [155_845, 3_679, 562],
    [20_000, 472, 72],
    [200_000, 4_720, 720],
    [20_500, 484, 74],
    [205_836, 4_859, 742],
    [206_922, 4_885, 746],
    [20_808, 493, 76],
    [21_013, 497, 76],
    [21_420, 507, 78],
    [21_676, 512, 78],
    [30_000, 708, 108],
    [307_938, 7_267, 1_108],
    [31_110, 735, 112],
    [41_616, 983, 150],
    [41_718, 985, 150],
    [46_818, 1_105, 168],
    [50_000, 1_180, 180],
    [51_918, 1_227, 188],
    [52_281, 1_234, 188],
    [52_282, 1_234, 188],
    [52_530, 1_241, 190],
    [52_879, 1_248, 190],
    [52_986, 1_250, 190],
    [5_720, 135, 20],
    [62_628, 1_479, 226],
    [62_730, 1_481, 226],
    [72_828, 1_719, 262],
    [81_746, 1_929, 294],
    [83_028, 1_959, 298],
  ];
  it.each(razorpay)('Razorpay on %i paise: fee %i, GST %i', (amount, fee, tax) => {
    expect(providerCostParts(amount, RAZORPAY)).toEqual({
      feeMinor: fee - tax,
      taxMinor: tax,
      totalMinor: fee,
    });
  });

  it('Razorpay cardless EMI at 3% + GST, same rounding', () => {
    expect(providerCostMinor(367_710, { ...RAZORPAY, percentBps: 300 })).toBe(13_018);
  });

  // Stripe test-mode charges, 2026-12: 2.9% + 30c, rounded to the nearest cent.
  it.each([
    [1_121, 63],
    [1_162, 64],
    [2_192, 94],
  ])('Stripe on %i cents: %i', (amount, fee) => {
    expect(providerCostMinor(amount, STRIPE)).toBe(fee);
  });

  it('nothing on nothing', () => {
    expect(providerCostMinor(0, STRIPE)).toBe(0);
    expect(providerCostMinor(-5, RAZORPAY)).toBe(0);
  });
});

describe('costRecoveryFeeMinor: the least fee that covers the cost (property sweep)', () => {
  /*
    For every amount 1..1,000,000 minor units, with the buyer paying the fee (so the fee is part
    of what the provider charges on), with and without a tax added on top:
      F >= providerCost(T(F))       the cost is covered;
      F - 1 < providerCost(T(F-1))  and one unit less would not cover it: no buffer.
  */
  const sweep = (rate: ProviderCostRate, charged: (base: number, f: number) => number) => {
    let failures = 0;
    for (let base = 1; base <= 1_000_000; base++) {
      const f = costRecoveryFeeMinor((x) => charged(base, x), rate);
      const covers = f >= providerCostMinor(charged(base, f), rate);
      const least = f === 0 || f - 1 < providerCostMinor(charged(base, f - 1), rate);
      if (!covers || !least) failures++;
    }
    return failures;
  };
  const gstOnFee = (base: number, f: number) => base + f + Math.round((f * 1800) / 10_000);
  const salesTaxOnAll = (base: number, f: number) =>
    base + f + Math.round(((base + f) * 888) / 10_000);

  it('INR (Razorpay), fee in the charge', () => {
    expect(sweep(RAZORPAY, (b, f) => b + f)).toBe(0);
  });
  it('INR (Razorpay), fee in the charge with 18% GST on the fee added on top', () => {
    expect(sweep(RAZORPAY, gstOnFee)).toBe(0);
  });
  it('USD (Stripe), fee in the charge', () => {
    expect(sweep(STRIPE, (b, f) => b + f)).toBe(0);
  });
  it('USD (Stripe), fee in the charge with 8.88% sales tax on the whole charge', () => {
    expect(sweep(STRIPE, salesTaxOnAll)).toBe(0);
  });

  it('worked examples', () => {
    // Rs 200 + Rs 5 booking fee: provider takes 2% + GST on Rs 209.97 = Rs 4.96 + ... exactly covered.
    const f = costRecoveryFeeMinor((x) => 20_500 + x, RAZORPAY);
    expect(f).toBe(496);
    expect(providerCostMinor(20_500 + f, RAZORPAY)).toBe(496);
    // $10 + 99c: Stripe on $11.62 is 64c.
    expect(costRecoveryFeeMinor((x) => 1_099 + x, STRIPE)).toBe(64);
    expect(providerCostMinor(1_163, STRIPE)).toBe(64);
  });
});

describe('calculateFees in COST_RECOVERY', () => {
  const tiers = [{ minMinor: 0, maxMinor: null, feeMinor: 99 }];
  const usd: ProcessingFeeRate = {
    mode: 'COST_RECOVERY',
    percentBps: 200,
    fixedMinor: 0,
    provider: STRIPE,
  };
  const inr: ProcessingFeeRate = { ...usd, provider: RAZORPAY };
  const calc = (feeMode: FeeMode, extra: Partial<Parameters<typeof calculateFees>[0]> = {}) =>
    calculateFees({
      subtotalMinor: 1_000,
      feeMode,
      tiers,
      currency: 'USD',
      processingRate: usd,
      ...extra,
    });

  it('CUSTOMER_PAYS: grossed up, the fee is the cost on the whole charge', () => {
    const r = calc(FeeMode.CUSTOMER_PAYS);
    expect(r.paymentFeeMinor).toBe(64);
    expect(r.totalMinor).toBe(1_163);
    expect(providerCostMinor(r.totalMinor, STRIPE)).toBe(r.paymentFeeMinor);
  });

  it('ORGANIZER_PAYS: the cost on what is actually collected, no gross-up', () => {
    const r = calc(FeeMode.ORGANIZER_PAYS);
    expect(r.totalMinor).toBe(1_000);
    expect(r.paymentFeeMinor).toBe(providerCostMinor(1_000, STRIPE)); // 59
    expect(r.organizerFeeMinor).toBe(99 + 59);
  });

  it('SHARED: the buyer pays half the fees, and the fee covers the cost on that charge', () => {
    const r = calc(FeeMode.SHARED);
    expect(r.customerFeeMinor).toBe(Math.ceil((99 + r.paymentFeeMinor) / 2));
    expect(r.paymentFeeMinor).toBeGreaterThanOrEqual(providerCostMinor(r.totalMinor, STRIPE));
    const less = 1_000 + Math.ceil((99 + r.paymentFeeMinor - 1) / 2);
    expect(r.paymentFeeMinor - 1).toBeLessThan(providerCostMinor(less, STRIPE));
  });

  it('a free event and a 100% coupon pay nothing', () => {
    expect(calc(FeeMode.CUSTOMER_PAYS, { subtotalMinor: 0 }).paymentFeeMinor).toBe(0);
    const coupon = calc(FeeMode.CUSTOMER_PAYS, { discountMinor: 1_000 });
    expect([coupon.paymentFeeMinor, coupon.bookingFeeMinor, coupon.totalMinor]).toEqual([0, 0, 0]);
  });

  it('tax added on top of the fee (India GST on fees) is part of the charge', () => {
    const gst = [
      {
        id: 'gst',
        label: 'GST',
        rateBasisPoints: 1800,
        appliesTo: 'FEES' as const,
        inclusive: false,
        country: '*',
        region: '*',
        currency: 'INR',
      },
    ];
    const r = calculateFees({
      subtotalMinor: 20_000,
      feeMode: FeeMode.CUSTOMER_PAYS,
      tiers: [{ minMinor: 0, maxMinor: null, feeMinor: 500 }],
      currency: 'INR',
      processingRate: inr,
      taxRules: gst as never,
    });
    expect(r.taxMinor).toBeGreaterThan(0);
    expect(r.paymentFeeMinor).toBeGreaterThanOrEqual(providerCostMinor(r.totalMinor, RAZORPAY));
    expect(r.paymentFeeMinor).toBe(providerCostMinor(r.totalMinor, RAZORPAY));
  });

  it('a WAIVE policy zeroes the booking fee only; the processing fee still recovers the cost', () => {
    const waive: FeePolicyRow = {
      id: 'w',
      scope: 'EVENT',
      eventId: 'e',
      organizationId: 'o',
      kind: 'WAIVE',
      currency: null,
      startsAt: new Date(0),
      endsAt: null,
      maxOrders: null,
      usedOrders: 0,
      status: 'ACTIVE',
      version: 1,
    };
    const out = calculateFeesWithPolicy({
      subtotalMinor: 1_000,
      feeMode: FeeMode.CUSTOMER_PAYS,
      currency: 'USD',
      processingRate: usd,
      baseTiers: tiers,
      policy: { ...waive, applied: { kind: 'WAIVE' } } as never,
    });
    expect(out.fees.bookingFeeMinor).toBe(0);
    expect(out.fees.paymentFeeMinor).toBe(61); // Stripe on $10.61
    expect(providerCostMinor(out.fees.totalMinor, STRIPE)).toBe(61);
  });

  it('FLAT is exactly as before (2% of tickets + booking fee)', () => {
    const r = calculateFees({ subtotalMinor: 1_000, feeMode: FeeMode.CUSTOMER_PAYS, tiers });
    expect(r.paymentFeeMinor).toBe(22);
  });
});

describe('the booking snapshot of what priced the fee', () => {
  it('round-trips a COST_RECOVERY rate', () => {
    const rate: ProcessingFeeRate = {
      mode: 'COST_RECOVERY',
      percentBps: 200,
      fixedMinor: 0,
      provider: STRIPE,
    };
    const snap = bookingProcessingSnapshot(rate);
    expect(snap).toEqual({
      paymentFeeBps: 200,
      paymentFeeFixedMinor: 0,
      paymentFeeMode: 'COST_RECOVERY',
      providerFeeModel: 'stripe',
      providerFeeBps: 290,
      providerFeeFixedMinor: 30,
      providerFeeTaxBps: 0,
    });
    expect(bookingProcessingRate(snap)).toEqual(rate);
  });

  it('a FLAT rate keeps no provider rates', () => {
    const snap = bookingProcessingSnapshot({ percentBps: 250, fixedMinor: 10 });
    expect(snap.paymentFeeMode).toBe('FLAT');
    expect(snap.providerFeeBps).toBeNull();
    expect(bookingProcessingRate(snap)).toEqual({ percentBps: 250, fixedMinor: 10 });
  });

  it('a booking from before any snapshot (all NULL) reads as the old 2%', () => {
    expect(
      bookingProcessingRate({
        paymentFeeBps: null,
        paymentFeeFixedMinor: null,
        paymentFeeMode: null,
        providerFeeModel: null,
        providerFeeBps: null,
      }),
    ).toEqual({ percentBps: 200, fixedMinor: 0 });
  });

  it('a COST_RECOVERY rate is never the default and changes the fee version', () => {
    const cr: ProcessingFeeRate = {
      mode: 'COST_RECOVERY',
      percentBps: 200,
      fixedMinor: 0,
      provider: STRIPE,
    };
    expect(isDefaultProcessingRate(cr)).toBe(false);
    expect(feeVersion('v1', cr)).not.toBe('v1');
    expect(feeVersion('v1', { ...cr, provider: { ...STRIPE, fixedMinor: 31 } })).not.toBe(
      feeVersion('v1', cr),
    );
    expect(feeVersion('v1', { percentBps: 200, fixedMinor: 0 })).toBe('v1');
  });
});
