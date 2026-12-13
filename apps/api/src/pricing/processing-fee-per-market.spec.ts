import { FeeMode } from '@eticketsgo/shared-types';
import {
  calculateFees,
  DEFAULT_PROCESSING_FEE_RATE,
  processingFeeMinor,
  type FeeTier,
  type ProcessingFeeRate,
} from './fee-calculator';
import { appliedFeePolicy, calculateFeesWithPolicy, type FeePolicyRow } from './fee-policy';
import { estimateProcessingFee } from '../payments/processing-fee/processing-fee-rates';
import { bookingProcessingRate } from './processing-fee-settings.service';

/**
 * The payment processing fee per market: percentage + optional fixed part, PER BOOKING.
 *
 *   paymentFeeMinor = round half up(percentBps x (tickets after discount + booking fee) / 10000)
 *                     + fixedMinor            (and 0 when there is nothing to pay)
 *
 * Rounded once per booking to a whole minor unit (paisa / cent) with Math.round, which on a
 * non-negative number rounds .5 UP. Every amount below is in minor units.
 *
 * Owner targets (2026-12-13): India 2.5% (while GST on our fees is off), USA 3% + 30c. Deploy
 * default for both: 2%, no fixed part (today's constant).
 */
const INDIA: ProcessingFeeRate = { percentBps: 250, fixedMinor: 0 };
const USA: ProcessingFeeRate = { percentBps: 300, fixedMinor: 30 };

/** Rs 10 per paid ticket (PROD-like India band) / 99c per paid ticket (USA). */
const INR_PER_TICKET: FeeTier[] = [
  { minMinor: 0, maxMinor: null, feeMinor: 1_000, type: 'FIXED_PER_TICKET' },
];
const USD_PER_TICKET: FeeTier[] = [
  { minMinor: 0, maxMinor: null, feeMinor: 99, type: 'FIXED_PER_TICKET' },
];
const USD_FLAT: FeeTier[] = [{ minMinor: 0, maxMinor: null, feeMinor: 99, type: 'FLAT' }];

const fees = (o: {
  unit: number;
  qty: number;
  rate: ProcessingFeeRate;
  tiers: FeeTier[];
  currency: 'INR' | 'USD';
  feeMode?: FeeMode;
  discountMinor?: number;
}) =>
  calculateFees({
    subtotalMinor: o.unit * o.qty,
    discountMinor: o.discountMinor ?? 0,
    feeMode: o.feeMode ?? FeeMode.CUSTOMER_PAYS,
    tiers: o.tiers,
    ticketCount: o.unit > 0 ? o.qty : 0,
    lines: [{ unitPriceMinor: o.unit, quantity: o.qty }],
    currency: o.currency,
    paymentFeeBps: o.rate.percentBps,
    paymentFeeFixedMinor: o.rate.fixedMinor,
  });

describe('processing fee: base and rounding', () => {
  it('is the percentage of (tickets after discount + booking fee) plus the fixed part', () => {
    // USA, 1 x $10.00 with a 99c booking fee: 3% of $10.99 = 32.97c -> 33c, + 30c = 63c.
    expect(processingFeeMinor(1_000, 99, USA)).toBe(63);
    // India, 1 x Rs 100 with a Rs 10 booking fee: 2.5% of Rs 110 = Rs 2.75 exactly.
    expect(processingFeeMinor(10_000, 1_000, INDIA)).toBe(275);
  });

  it('rounds the percentage half UP to a whole minor unit, once, before the fixed part', () => {
    expect(processingFeeMinor(50, 0, USA)).toBe(32); // 1.50c -> 2c, + 30c
    expect(processingFeeMinor(49, 0, USA)).toBe(31); // 1.47c -> 1c, + 30c
    expect(processingFeeMinor(20, 0, INDIA)).toBe(1); // 0.50 paise -> 1
    expect(processingFeeMinor(19, 0, INDIA)).toBe(0); // 0.475 paise -> 0
  });

  it('defaults to today: 2%, no fixed part (what the deploy seeds for INR and USD)', () => {
    expect(DEFAULT_PROCESSING_FEE_RATE).toEqual({ percentBps: 200, fixedMinor: 0 });
    // The old formula, unchanged: round(200 x 10_99 / 10000) = 21.98 -> 22.
    expect(processingFeeMinor(1_000, 99, DEFAULT_PROCESSING_FEE_RATE)).toBe(22);
    const omitted = calculateFees({
      subtotalMinor: 1_000,
      feeMode: FeeMode.CUSTOMER_PAYS,
      tiers: USD_FLAT,
      currency: 'USD',
    });
    expect(omitted.paymentFeeMinor).toBe(22);
  });

  it('a booking with no rate snapshot (sold before this release) re-prices at 2%, no fixed', () => {
    expect(bookingProcessingRate({ paymentFeeBps: null, paymentFeeFixedMinor: null })).toEqual({
      percentBps: 200,
      fixedMinor: 0,
    });
    expect(bookingProcessingRate({ paymentFeeBps: 300, paymentFeeFixedMinor: 30 })).toEqual(USA);
  });
});

describe('processing fee: once per BOOKING, never per ticket (1 / 2 / 4 / 10 tickets)', () => {
  // [tickets, booking fee, processing fee, buyer total]
  it.each([
    [1, 99, 63, 1_162], // 3% of 10.99 = 32.97 -> 33 + 30
    [2, 198, 96, 2_294], // 3% of 21.98 = 65.94 -> 66 + 30
    [4, 396, 162, 4_558], // 3% of 43.96 = 131.88 -> 132 + 30
    [10, 990, 360, 11_350], // 3% of 109.90 = 329.70 -> 330 + 30
  ])('USA 3%% + 30c, %i x $10 (99c per ticket booking fee)', (qty, booking, processing, total) => {
    const f = fees({ unit: 1_000, qty, rate: USA, tiers: USD_PER_TICKET, currency: 'USD' });
    expect([f.bookingFeeMinor, f.paymentFeeMinor, f.totalMinor]).toEqual([
      booking,
      processing,
      total,
    ]);
  });

  it.each([
    [1, 1_000, 650, 26_650], // 2.5% of Rs 260
    [2, 2_000, 1_300, 53_300], // 2.5% of Rs 520
    [4, 4_000, 2_600, 106_600], // 2.5% of Rs 1,040
    [10, 10_000, 6_500, 266_500], // 2.5% of Rs 2,600
  ])(
    'India 2.5%%, %i x Rs 250 (Rs 10 per ticket booking fee)',
    (qty, booking, processing, total) => {
      const f = fees({ unit: 25_000, qty, rate: INDIA, tiers: INR_PER_TICKET, currency: 'INR' });
      expect([f.bookingFeeMinor, f.paymentFeeMinor, f.totalMinor]).toEqual([
        booking,
        processing,
        total,
      ]);
    },
  );

  it('a mixed cart with free tickets still pays the fixed part once', () => {
    const f = calculateFees({
      subtotalMinor: 1_000,
      feeMode: FeeMode.CUSTOMER_PAYS,
      tiers: USD_PER_TICKET,
      currency: 'USD',
      ticketCount: 1,
      lines: [
        { unitPriceMinor: 0, quantity: 3 },
        { unitPriceMinor: 1_000, quantity: 1 },
      ],
      paymentFeeBps: USA.percentBps,
      paymentFeeFixedMinor: USA.fixedMinor,
    });
    expect([f.bookingFeeMinor, f.paymentFeeMinor]).toEqual([99, 63]);
  });
});

describe('processing fee: free stays free', () => {
  it('a free event has no booking fee, no processing fee (fixed part included), total 0', () => {
    for (const [rate, currency] of [
      [USA, 'USD'],
      [INDIA, 'INR'],
    ] as const) {
      const f = fees({ unit: 0, qty: 4, rate, tiers: USD_PER_TICKET, currency });
      expect([f.bookingFeeMinor, f.paymentFeeMinor, f.customerFeeMinor, f.totalMinor]).toEqual([
        0, 0, 0, 0,
      ]);
    }
  });

  it('a 100% coupon makes the order free: no fees at all', () => {
    const f = fees({
      unit: 2_500,
      qty: 2,
      rate: USA,
      tiers: USD_PER_TICKET,
      currency: 'USD',
      discountMinor: 5_000,
    });
    expect([f.netSubtotalMinor, f.bookingFeeMinor, f.paymentFeeMinor, f.totalMinor]).toEqual([
      0, 0, 0, 0,
    ]);
  });
});

describe('processing fee: coupons and discounts', () => {
  it('is taken of the tickets AFTER the discount, plus the booking fee', () => {
    // $50 ticket, $10 off: net $40; booking 99c; 3% of $40.99 = 122.97 -> 123, + 30 = 153.
    const f = fees({
      unit: 5_000,
      qty: 1,
      rate: USA,
      tiers: USD_FLAT,
      currency: 'USD',
      discountMinor: 1_000,
    });
    expect([f.netSubtotalMinor, f.bookingFeeMinor, f.paymentFeeMinor, f.totalMinor]).toEqual([
      4_000, 99, 153, 4_252,
    ]);
  });
});

describe('processing fee: fee modes (the amount is the same; who bears it differs)', () => {
  const at = (feeMode: FeeMode) =>
    fees({ unit: 1_000, qty: 2, rate: USA, tiers: USD_PER_TICKET, currency: 'USD', feeMode });

  it('CUSTOMER_PAYS: the buyer pays booking + processing on top', () => {
    const f = at(FeeMode.CUSTOMER_PAYS);
    expect([f.paymentFeeMinor, f.customerFeeMinor, f.organizerFeeMinor, f.totalMinor]).toEqual([
      96,
      198 + 96,
      0,
      2_000 + 198 + 96,
    ]);
  });

  it('ORGANIZER_PAYS: the buyer pays the tickets only; the organizer bears both fees', () => {
    const f = at(FeeMode.ORGANIZER_PAYS);
    expect([f.paymentFeeMinor, f.customerFeeMinor, f.organizerFeeMinor, f.totalMinor]).toEqual([
      96,
      0,
      198 + 96,
      2_000,
    ]);
  });

  it('SHARED: the buyer pays half the fees (odd cent up), the organizer the rest', () => {
    const f = at(FeeMode.SHARED);
    // fees 294: buyer 147, organizer 147.
    expect([f.paymentFeeMinor, f.customerFeeMinor, f.organizerFeeMinor, f.totalMinor]).toEqual([
      96, 147, 147, 2_147,
    ]);
  });
});

describe('processing fee: a waived booking fee does NOT waive processing', () => {
  const waiver: FeePolicyRow = {
    id: 'p',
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
  const priced = (rate: ProcessingFeeRate, tiers: FeeTier[], unit: number, currency: string) =>
    calculateFeesWithPolicy({
      subtotalMinor: unit,
      feeMode: FeeMode.CUSTOMER_PAYS,
      currency,
      ticketCount: 1,
      paymentFeeBps: rate.percentBps,
      paymentFeeFixedMinor: rate.fixedMinor,
      baseTiers: tiers,
      policy: { ...waiver, applied: appliedFeePolicy(waiver) },
    });

  it('USA $10, booking fee waived: processing 3% of $10 + 30c = 60c still charged', () => {
    const o = priced(USA, USD_FLAT, 1_000, 'USD');
    expect(o.policy?.kind).toBe('WAIVE');
    expect([o.fees.bookingFeeMinor, o.fees.paymentFeeMinor, o.fees.totalMinor]).toEqual([
      0, 60, 1_060,
    ]);
    expect(o.feeWaivedMinor).toBe(99);
  });

  it('India Rs 500, booking fee waived: processing 2.5% of Rs 500 = Rs 12.50 still charged', () => {
    const o = priced(INDIA, INR_PER_TICKET, 50_000, 'INR');
    expect([o.fees.bookingFeeMinor, o.fees.paymentFeeMinor, o.fees.totalMinor]).toEqual([
      0, 1_250, 51_250,
    ]);
  });
});

describe('processing fee: tax on fees (India GST on our fees, when active)', () => {
  it('is charged ON TOP of the fees (booking + processing), never taken out of them', () => {
    const f = calculateFees({
      subtotalMinor: 25_000,
      feeMode: FeeMode.CUSTOMER_PAYS,
      tiers: INR_PER_TICKET,
      currency: 'INR',
      ticketCount: 1,
      paymentFeeBps: INDIA.percentBps,
      paymentFeeFixedMinor: INDIA.fixedMinor,
      taxRules: [
        {
          label: 'GST on fees',
          rateBasisPoints: 1_800,
          appliesTo: 'FEES',
          country: 'India',
          currency: 'INR',
          active: true,
        },
      ],
      taxPlace: { country: 'India', currency: 'INR' },
    });
    // Processing is unchanged by the tax: 2.5% of (Rs 250 + Rs 10) = Rs 6.50.
    expect(f.paymentFeeMinor).toBe(650);
    expect(f.customerFeeMinor).toBe(1_650);
    // 18% of the fees Rs 16.50 = Rs 2.97, added: total Rs 250 + 16.50 + 2.97.
    const feeTax = f.taxLines.filter((l) => l.basis === 'FEES');
    expect(feeTax.map((l) => [l.baseMinor, l.amountMinor, l.inclusive])).toEqual([
      [1_650, 297, false],
    ]);
    expect(f.totalMinor).toBe(25_000 + 1_650 + 297);
  });
});

/*
  International cards. Checkout prices BEFORE the buyer picks a card, so the processing fee
  cannot (and does not) depend on the card: no surcharge is added. These pin the gap the
  platform absorbs, from the providers' published extra rates: Stripe +1.5% for a non-US card;
  Razorpay international cards at up to 3% (+18% GST on the fee).
*/
describe('processing fee: international cards (no surcharge; the gap is shown, not charged)', () => {
  const stripeIntl = (amount: number) => Math.round((amount * 440) / 10_000) + 30; // 2.9% + 1.5% + 30c
  const razorpayIntl = (amount: number) => {
    const fee = Math.round((amount * 300) / 10_000);
    return fee + Math.round((fee * 1_800) / 10_000);
  };

  it.each([
    // [tickets, collected, processing charged, intl cost, gap]
    [1, 1_162, 63, 81, -18],
    [4, 4_558, 162, 231, -69],
  ])(
    'USA 3%% + 30c, %i x $10: collected %i, processing %i, Stripe intl %i',
    (qty, total, fee, cost, gap) => {
      const f = fees({ unit: 1_000, qty, rate: USA, tiers: USD_PER_TICKET, currency: 'USD' });
      expect([f.totalMinor, f.paymentFeeMinor, stripeIntl(f.totalMinor)]).toEqual([
        total,
        fee,
        cost,
      ]);
      expect(f.paymentFeeMinor - stripeIntl(f.totalMinor)).toBe(gap);
    },
  );

  it.each([
    [1, 102_500, 2_500, 3_629, -1_129],
    [4, 410_000, 10_000, 14_514, -4_514],
  ])(
    'India 2.5%%, %i x Rs 1,000: collected %i, processing %i, Razorpay intl %i',
    (qty, total, fee, cost, gap) => {
      const f = fees({ unit: 100_000, qty, rate: INDIA, tiers: [], currency: 'INR' });
      expect([f.totalMinor, f.paymentFeeMinor, razorpayIntl(f.totalMinor)]).toEqual([
        total,
        fee,
        cost,
      ]);
      expect(f.paymentFeeMinor - razorpayIntl(f.totalMinor)).toBe(gap);
    },
  );
});

/*
  Property: at the provider's PUBLISHED domestic rate (processing-fee-rates.ts: Razorpay 2% + 18%
  GST on its fee; Stripe 2.9% + 30c), charged on the TOTAL collected (which includes our
  processing fee), does the processing fee collected cover the provider's cost?

  Swept over every order base (tickets after discount + booking fee) from 1 minor unit to
  Rs 20,000 / $20,000, buyer paying the fees (the total the provider charges on is largest then).
*/
describe('property: processing fee collected vs provider cost on the total collected', () => {
  const MAX = 2_000_000;
  const sweep = (rate: ProcessingFeeRate, provider: 'razorpay' | 'stripe', currency: string) => {
    let worst = 0;
    let lastShort = 0;
    for (let base = 1; base <= MAX; base += 1) {
      const fee = processingFeeMinor(base, 0, rate);
      const cost = estimateProcessingFee({ provider, currency, amountMinor: base + fee }).feeMinor;
      const margin = fee - cost;
      if (margin < worst) worst = margin;
      if (margin < 0) lastShort = base;
    }
    return { worst, lastShort };
  };

  it('India 2.5%: covers Razorpay 2% + GST on every order from Rs 6.60; below that 1 paisa short at worst', () => {
    const r = sweep(INDIA, 'razorpay', 'INR');
    expect(r.worst).toBe(-1); // rounding only
    expect(r.lastShort).toBe(659); // every order base from 660 paise (Rs 6.60) on is covered
  });

  it('USA 3% + 30c: 1 cent short of Stripe 2.9% + 30c on orders up to $64.83; covered from $64.84', () => {
    // Stripe's 2.9% is taken of the 30c we add too, so 3% + 30c is 0.87c short on the fixed part
    // until the 0.1% spread on the base pays for it (about $65). Reported, not hidden.
    const r = sweep(USA, 'stripe', 'USD');
    expect(r.worst).toBe(-1);
    expect(r.lastShort).toBe(6_483);
  });

  it('USA 3% + 31c would cover Stripe on every order (the option for the owner)', () => {
    expect(sweep({ percentBps: 300, fixedMinor: 31 }, 'stripe', 'USD')).toEqual({
      worst: 0,
      lastShort: 0,
    });
  });

  it("today's 2% does NOT cover either provider (why the rate is becoming configurable)", () => {
    expect(sweep(DEFAULT_PROCESSING_FEE_RATE, 'razorpay', 'INR').worst).toBeLessThan(-100);
    expect(sweep(DEFAULT_PROCESSING_FEE_RATE, 'stripe', 'USD').worst).toBeLessThan(-30);
  });
});
