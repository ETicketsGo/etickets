import { describe, expect, it } from 'vitest';
import {
  bandFeeText,
  bandRangeText,
  percentText,
  processingRateText,
  toMinor,
} from './fee-schedule-text';

const b = (over: Record<string, unknown>) => ({
  minMinor: 100,
  maxMinor: 9_999,
  type: 'FIXED_PER_TICKET' as const,
  feeMinor: 500,
  percentBps: null,
  minFeeMinor: null,
  maxFeeMinor: null,
  ...over,
});

describe('fee schedule text', () => {
  it('describes each band type from its numbers', () => {
    expect(bandFeeText(b({}), 'INR')).toMatch(/^₹5(\.00)? per ticket$/);
    expect(bandFeeText(b({ type: 'COMBINED', percentBps: 300, feeMinor: 99 }), 'USD')).toBe(
      '3% of the order + $0.99 per ticket',
    );
    expect(bandFeeText(b({ type: 'PERCENT', percentBps: 250 }), 'USD')).toBe('2.5% of the order');
    expect(bandFeeText(b({ type: 'FLAT', feeMinor: 2_000 }), 'INR')).toMatch(/per order$/);
    expect(
      bandFeeText(b({ type: 'PERCENT', percentBps: 500, maxFeeMinor: 50_000 }), 'INR'),
    ).toMatch(/\(at most ₹500(\.00)? per order\)$/);
  });

  it('names an open-ended band "and above"', () => {
    expect(bandRangeText(b({ minMinor: 5_000, maxMinor: null }), 'USD')).toBe('$50.00 and above');
    expect(bandRangeText(b({}), 'INR')).toMatch(/^₹1(\.00)? - ₹99\.99$/);
  });

  it('reads amounts people type', () => {
    expect(toMinor('12.5')).toBe(1_250);
    expect(toMinor('300')).toBe(30_000);
    expect(toMinor('-1')).toBeNull();
    expect(toMinor('abc')).toBeNull();
    expect(percentText(300)).toBe('3');
  });
});

describe('processingRateText', () => {
  it('says the percentage alone when there is no fixed part', () => {
    expect(processingRateText(250, 0, 'INR')).toBe('2.5%');
    expect(processingRateText(200, null, 'USD')).toBe('2%');
  });
  it('adds the fixed part per order when there is one', () => {
    expect(processingRateText(300, 30, 'USD')).toBe('3% + $0.30');
  });
});
