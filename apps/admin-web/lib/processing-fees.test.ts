import { describe, expect, it } from 'vitest';
import {
  bpsText,
  exampleFee,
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
