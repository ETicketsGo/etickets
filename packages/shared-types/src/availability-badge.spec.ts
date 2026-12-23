import { describe, expect, it } from 'vitest';
import { availabilityBadge, strongestAvailabilityBadge } from './availability-badge';

const base = { available: 100, capacity: 100, sold: 0, onSale: true, sessionSelling: true };
const both = { availabilityDisplay: 'BOTH', fewLeftThreshold: 10, fillingFastPercent: 70 } as const;

describe('availabilityBadge', () => {
  it.each([
    ['plenty left', { ...base }, both, null],
    [
      'few left',
      { ...base, available: 4, sold: 90 },
      { ...both, availabilityDisplay: 'COUNT' },
      { kind: 'FEW_LEFT', count: 4 },
    ],
    [
      'at the threshold',
      { ...base, available: 10, sold: 80 },
      { ...both, availabilityDisplay: 'COUNT' },
      { kind: 'FEW_LEFT', count: 10 },
    ],
    [
      'just over the threshold',
      { ...base, available: 11, sold: 50 },
      { ...both, availabilityDisplay: 'COUNT' },
      null,
    ],
    [
      'filling fast at 70%',
      { ...base, available: 30, sold: 70 },
      { ...both, availabilityDisplay: 'FILLING_FAST' },
      { kind: 'FILLING_FAST' },
    ],
    [
      'just under 70%',
      { ...base, available: 31, sold: 69 },
      { ...both, availabilityDisplay: 'FILLING_FAST' },
      null,
    ],
    [
      'FILLING_FAST mode never shows a count',
      { ...base, available: 3, sold: 97 },
      { ...both, availabilityDisplay: 'FILLING_FAST' },
      { kind: 'FILLING_FAST' },
    ],
    [
      'COUNT mode never shows filling fast',
      { ...base, available: 30, sold: 70 },
      { ...both, availabilityDisplay: 'COUNT' },
      null,
    ],
    [
      'NONE hides both',
      { ...base, available: 2, sold: 98 },
      { ...both, availabilityDisplay: 'NONE' },
      null,
    ],
    [
      'BOTH: count wins when both qualify',
      { ...base, available: 3, sold: 97 },
      both,
      { kind: 'FEW_LEFT', count: 3 },
    ],
    [
      'BOTH: filling fast when only that qualifies',
      { ...base, available: 30, sold: 70 },
      both,
      { kind: 'FILLING_FAST' },
    ],
    [
      'holds only: sold is zero so no filling fast',
      { ...base, available: 20, sold: 0 },
      both,
      null,
    ],
    [
      'tiny capacity never filling fast',
      { ...base, capacity: 8, available: 2, sold: 6 },
      { ...both, availabilityDisplay: 'FILLING_FAST' },
      null,
    ],
    ['sold out', { ...base, available: 0, sold: 100 }, both, null],
    ['sale closed', { ...base, available: 3, sold: 97, onSale: false }, both, null],
    [
      'session cancelled or over',
      { ...base, available: 3, sold: 97, sessionSelling: false },
      both,
      null,
    ],
    [
      'custom threshold',
      { ...base, available: 25, sold: 70 },
      { ...both, availabilityDisplay: 'COUNT', fewLeftThreshold: 25 },
      { kind: 'FEW_LEFT', count: 25 },
    ],
    [
      'defaults to COUNT, threshold 10',
      { ...base, available: 5, sold: 95 },
      {},
      { kind: 'FEW_LEFT', count: 5 },
    ],
  ] as const)('%s', (_name, input, settings, expected) => {
    expect(availabilityBadge(input, settings)).toEqual(expected);
  });

  it('picks the most urgent badge for a date', () => {
    expect(
      strongestAvailabilityBadge([
        null,
        { kind: 'FILLING_FAST' },
        { kind: 'FEW_LEFT', count: 6 },
        { kind: 'FEW_LEFT', count: 3 },
      ]),
    ).toEqual({ kind: 'FEW_LEFT', count: 3 });
    expect(strongestAvailabilityBadge([null])).toBeNull();
  });
});
