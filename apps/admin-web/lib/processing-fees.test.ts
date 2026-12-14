import { describe, expect, it } from 'vitest';
import {
  bpsText,
  costRecoveryExample,
  exampleFee,
  parseTaxPercent,
  providerCost,
  providerRatesText,
  fixedField,
  parseFixed,
  parsePercent,
  processingSplitLines,
  providerText,
  rateText,
} from './processing-fees';

const usd = (v: number) => `USD ${(v / 100).toFixed(2)}`;

describe('processing fee card words and numbers', () => {
  it('reads a percentage to basis points, 0 to 10 with two decimals', () => {
    expect(parsePercent('2.5')).toBe(250);
    expect(parsePercent('3')).toBe(300);
    expect(parsePercent('0')).toBe(0);
    expect(parsePercent('10.01')).toBeNull();
    expect(parsePercent('2.555')).toBeNull();
    expect(parsePercent('-1')).toBeNull();
    expect(parsePercent('abc')).toBeNull();
  });

  it('reads the fixed part in the currency, empty as none, at most 10.00', () => {
    expect(parseFixed('0.30', 'USD')).toBe(30);
    expect(parseFixed('', 'USD')).toBe(0);
    expect(parseFixed('10.01', 'USD')).toBeNull();
    expect(parseFixed('0.305', 'USD')).toBeNull();
    expect(fixedField(30, 'USD')).toBe('0.30');
    expect(fixedField(0, 'USD')).toBe('');
  });

  it('says the rate per booking, with the fixed part only when there is one', () => {
    expect(rateText(250, 0, 'INR')).toBe('2.5% per booking');
    expect(rateText(300, 30, 'USD')).toMatch(/^3% \+ .*0\.30 per booking$/);
    expect(bpsText(200)).toBe('2');
  });

  it('names the provider rate, GST on its fee included for Razorpay', () => {
    expect(
      providerText({ name: 'Razorpay', percentBps: 200, fixedMinor: 0, taxOnFeeBps: 1800 }, 'INR'),
    ).toBe('Razorpay charges 2% per payment plus 18% GST on its fee, on the total the buyer pays.');
    expect(
      providerText({ name: 'Stripe', percentBps: 290, fixedMinor: 30, taxOnFeeBps: 0 }, 'USD'),
    ).toMatch(/^Stripe charges 2\.9% \+ .*0\.30 per payment, on the total the buyer pays\.$/);
  });

  it('works an example the way checkout does: half up, once per booking, free is free', () => {
    expect(exampleFee(1_000, 300, 30)).toBe(60);
    expect(exampleFee(1_099, 300, 30)).toBe(63);
    expect(exampleFee(0, 300, 30)).toBe(0);
  });

  it('shows the split four ways and never estimates an unknown cost', () => {
    const lines = processingSplitLines(
      {
        payments: 5,
        processingFeesMinor: 1_000,
        processingFeesReturnedMinor: 63,
        knownCostPayments: 3,
        unknownCostPayments: 2,
        providerCostMinor: 590,
        processingFeesOnKnownMinor: 600,
        differenceMinor: 10,
      },
      usd,
    );
    expect(lines.map((l) => [l.label, l.value])).toEqual([
      ['Processing fees collected', 'USD 10.00'],
      ['Given back on cancellations', '- USD 0.63'],
      ['Provider cost (recorded)', 'USD 5.90'],
      ['Processing fees kept on those payments', 'USD 6.00'],
      ['Difference (kept minus provider cost)', 'USD 0.10'],
    ]);
    expect(lines[2].note).toContain('2 payments without one: unknown, not estimated.');
    const negative = processingSplitLines(
      {
        payments: 1,
        processingFeesMinor: 22,
        knownCostPayments: 1,
        unknownCostPayments: 0,
        providerCostMinor: 63,
        processingFeesOnKnownMinor: 22,
        differenceMinor: -41,
      },
      usd,
    );
    expect(negative[1].value).toBe('USD 0.00'); // an api without the field: nothing given back
    expect(negative[4].value).toBe('- USD 0.41');
    expect(negative[2].note).toBe("On the 1 payment, the provider's own figure.");
    // Nothing recorded yet: the figures say Unknown, never 0.00.
    const none = processingSplitLines(
      {
        payments: 3,
        processingFeesMinor: 11_307,
        knownCostPayments: 0,
        unknownCostPayments: 3,
        providerCostMinor: 0,
        processingFeesOnKnownMinor: 0,
        differenceMinor: 0,
      },
      usd,
    );
    expect(none.map((l) => l.value)).toEqual([
      'USD 113.07',
      'USD 0.00',
      'Unknown',
      'Unknown',
      'Unknown',
    ]);
  });
});

describe('cost recovery on the card', () => {
  const STRIPE = { percentBps: 290, fixedMinor: 30, taxOnFeeBps: 0 };
  const RAZORPAY = { percentBps: 200, fixedMinor: 0, taxOnFeeBps: 1800 };

  it('reads the tax on the provider fee, 0 to 30%', () => {
    expect(parseTaxPercent('18')).toBe(1800);
    expect(parseTaxPercent('')).toBe(0);
    expect(parseTaxPercent('30.01')).toBeNull();
    expect(parseTaxPercent('x')).toBeNull();
  });

  it('describes the provider rates', () => {
    expect(providerRatesText(RAZORPAY, 'INR')).toContain('2% + 18% GST on the fee');
    expect(providerRatesText(STRIPE, 'USD')).toMatch(/^2\.9% \+ .*0\.30$/);
  });

  it('rounds as the providers do (same as the api, calibrated on QA payments)', () => {
    expect(providerCost(21_013, RAZORPAY, 'INR')).toBe(497);
    expect(providerCost(20_500, RAZORPAY, 'INR')).toBe(484);
    expect(providerCost(2_192, STRIPE, 'USD')).toBe(94);
    expect(providerCost(1_162, STRIPE, 'USD')).toBe(64);
    expect(providerCost(0, STRIPE, 'USD')).toBe(0);
  });

  it('the example is the least fee covering the cost on the whole payment', () => {
    for (const [base, p, c] of [
      [1_000, STRIPE, 'USD'],
      [1_000, RAZORPAY, 'INR'],
      [123_457, RAZORPAY, 'INR'],
    ] as const) {
      const f = costRecoveryExample(base, p, c);
      expect(f).toBeGreaterThanOrEqual(providerCost(base + f, p, c));
      expect(f - 1).toBeLessThan(providerCost(base + f - 1, p, c));
    }
    expect(costRecoveryExample(0, STRIPE, 'USD')).toBe(0);
  });

  it('the split shows provider GST, the absorbed international extra, and each method', () => {
    const lines = processingSplitLines(
      {
        payments: 3,
        processingFeesMinor: 1_500,
        knownCostPayments: 3,
        unknownCostPayments: 0,
        providerCostMinor: 1_600,
        processingFeesOnKnownMinor: 1_500,
        differenceMinor: -100,
        providerTaxMinor: 200,
        providerTaxKnownPayments: 3,
        internationalPayments: 1,
        internationalExtraMinor: 120,
        byMethod: [
          {
            method: 'card',
            payments: 2,
            processingFeesMinor: 1_000,
            knownCostPayments: 2,
            providerCostMinor: 1_100,
          },
          {
            method: 'unknown',
            payments: 1,
            processingFeesMinor: 500,
            knownCostPayments: 0,
            providerCostMinor: 0,
          },
        ],
      },
      usd,
    );
    const by = (label: string) => lines.find((l) => l.label === label);
    expect(by('Provider tax inside its cost (GST)')?.value).toBe('USD 2.00');
    expect(by('International extra cost (absorbed)')?.value).toBe('USD 1.20');
    expect(by('By method: card')?.value).toBe('USD 10.00 collected, cost USD 11.00');
    // A missing cost is Unknown, never 0.
    expect(by('By method: not stated')?.value).toBe('USD 5.00 collected, cost Unknown');
    // No international payment recorded: Unknown, never 0.00 (older payments have no flag).
    const none = processingSplitLines(
      {
        payments: 1,
        processingFeesMinor: 100,
        knownCostPayments: 1,
        unknownCostPayments: 0,
        providerCostMinor: 100,
        processingFeesOnKnownMinor: 100,
        differenceMinor: 0,
        internationalPayments: 0,
        internationalExtraMinor: 0,
      },
      usd,
    );
    expect(none.find((l) => l.label === 'International extra cost (absorbed)')?.value).toBe(
      'Unknown',
    );
  });

  it('an older api without the new fields shows the old four lines only', () => {
    const lines = processingSplitLines(
      {
        payments: 1,
        processingFeesMinor: 100,
        knownCostPayments: 1,
        unknownCostPayments: 0,
        providerCostMinor: 90,
        processingFeesOnKnownMinor: 100,
        differenceMinor: 10,
      },
      usd,
    );
    expect(lines).toHaveLength(5);
  });
});
