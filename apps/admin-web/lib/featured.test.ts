import { describe, expect, it } from 'vitest';
import { calendarDate, canEndNow, decisionNoteLabel } from './featured';

const NOW = new Date('2026-12-20T12:00:00Z');
const base = {
  status: 'APPROVED' as const,
  approvedFrom: '2026-12-19T00:00:00Z',
  approvedUntil: '2026-12-30T23:59:59Z',
  endedAt: null,
};

describe('featured page helpers', () => {
  it('shows a date-only value as the same calendar day, whatever the time zone', () => {
    expect(calendarDate('2026-12-30T00:00:00.000Z')).toMatch(/30/);
    expect(calendarDate('2026-12-30T00:00:00.000Z')).not.toMatch(/29/);
  });

  it('offers End now only on an approved spot that is running and not yet ended', () => {
    expect(canEndNow(base, NOW)).toBe(true);
    expect(canEndNow({ ...base, status: 'PENDING' as never }, NOW)).toBe(false);
    expect(canEndNow({ ...base, endedAt: '2026-12-20T10:00:00Z' }, NOW)).toBe(false);
    expect(canEndNow({ ...base, approvedFrom: '2026-12-25T00:00:00Z' }, NOW)).toBe(false);
    expect(canEndNow({ ...base, approvedUntil: '2026-12-20T11:00:00Z' }, NOW)).toBe(false);
  });

  it('calls the note on an approval Note, as the approve form does', () => {
    expect(decisionNoteLabel('APPROVED')).toBe('Note');
    expect(decisionNoteLabel('REJECTED')).toBe('Reason');
  });
});
