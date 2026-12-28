import { describe, expect, it } from 'vitest';
import {
  availabilityBody,
  availabilityErrors,
  availabilityFormFrom,
  availabilityPreview,
} from './availability-display-model';

describe('availability on the event page', () => {
  it('starts from the defaults for an event that never set it', () => {
    expect(availabilityFormFrom({})).toEqual({ mode: 'COUNT', threshold: '10', percent: '70' });
  });

  it('accepts 1-100 left and 50-95 percent, and refuses the rest in words', () => {
    const ok = { mode: 'BOTH', threshold: '100', percent: '50' } as const;
    expect(availabilityErrors(ok)).toEqual({ threshold: null, percent: null });
    expect(availabilityErrors({ ...ok, threshold: '0' }).threshold).toMatch(/1 to 100/);
    expect(availabilityErrors({ ...ok, threshold: '101' }).threshold).toMatch(/1 to 100/);
    expect(availabilityErrors({ ...ok, percent: '49' }).percent).toMatch(/50 to 95/);
    expect(availabilityErrors({ ...ok, percent: '96' }).percent).toMatch(/50 to 95/);
    expect(availabilityErrors({ ...ok, percent: '7.5' }).percent).toMatch(/50 to 95/);
  });

  it('does not complain about a number the chosen mode does not use', () => {
    expect(availabilityErrors({ mode: 'NONE', threshold: 'x', percent: 'y' })).toEqual({
      threshold: null,
      percent: null,
    });
    expect(availabilityErrors({ mode: 'COUNT', threshold: '10', percent: 'y' }).percent).toBeNull();
  });

  it('sends the typed numbers, keeping the saved one when a mode ignores a bad entry', () => {
    const saved = availabilityFormFrom({ fewLeftThreshold: 15, fillingFastPercent: 80 });
    expect(availabilityBody({ mode: 'COUNT', threshold: '5', percent: 'zzz' }, saved)).toEqual({
      availabilityDisplay: 'COUNT',
      fewLeftThreshold: 5,
      fillingFastPercent: 80,
    });
  });

  it('previews with the same rule buyers get', () => {
    const rows = availabilityPreview({ mode: 'BOTH', threshold: '10', percent: '70' });
    expect(rows.map((r) => r.badge)).toEqual([
      null,
      { kind: 'FILLING_FAST' },
      { kind: 'FEW_LEFT', count: 10 },
      null,
    ]);
    expect(
      availabilityPreview({ mode: 'NONE', threshold: '10', percent: '70' }).every((r) => !r.badge),
    ).toBe(true);
  });
});
