import { describe, expect, it } from 'vitest';
import type { SeatCounts } from '@eticketsgo/web-kit';
import {
  availState,
  barParts,
  extrasLine,
  restrictedMessage,
  partSoldNote,
  resultMessage,
  seatedDates,
  summaryItems,
} from './seat-availability-model';

const base: SeatCounts = {
  physical: 0,
  onSale: 0,
  sold: 0,
  held: 0,
  closed: 0,
  hidden: 0,
  house: 0,
  otherBlocked: 0,
  restrictedView: 0,
  restrictedViewOnSale: 0,
  accessible: 0,
  partSoldUnits: 0,
};
const c = (o: Partial<SeatCounts>): SeatCounts => ({ ...base, ...o });
const res = (
  action: 'OPEN' | 'CLOSE' | 'HIDE',
  sessions: Partial<{
    changed: number;
    keptSold: number;
    keptHeld: number;
    keptOtherBlock: number;
  }>[],
) => ({
  action,
  sessions: sessions.map((s, i) => ({
    sessionId: `s${i}`,
    matched: 0,
    changed: 0,
    keptSold: 0,
    keptHeld: 0,
    keptOtherBlock: 0,
    ...s,
  })),
});

describe('availState', () => {
  it('derives each state', () => {
    expect(availState(c({ onSale: 10 }))).toBe('ON');
    expect(availState(c({ onSale: 10, sold: 5 }))).toBe('ON');
    expect(availState(c({ closed: 10, sold: 2 }))).toBe('CLOSED');
    expect(availState(c({ hidden: 10 }))).toBe('HIDDEN');
  });
  it('is mixed when states differ', () => {
    expect(availState(c({ onSale: 4, closed: 6 }))).toBe('MIXED');
    expect(availState(c({ closed: 4, hidden: 6 }))).toBe('MIXED');
  });
  it('is locked when nothing can change', () => {
    expect(availState(c({ sold: 9, held: 1 }))).toBe('LOCKED');
  });
});

describe('summary', () => {
  it('always shows room, on sale and sold; extras only when present', () => {
    expect(summaryItems(c({ physical: 5 })).map((i) => i.label)).toEqual([
      'In the room',
      'On sale',
      'Sold',
    ]);
    expect(summaryItems(c({ closed: 2, house: 1 })).map((i) => i.label)).toContain('Closed');
  });
  it('words the extras line', () => {
    expect(extrasLine(c({}))).toBe('');
    expect(extrasLine(c({ accessible: 4, restrictedView: 8 }))).toBe(
      '4 wheelchair spaces and companion seats - 8 restricted-view seats',
    );
  });
});

describe('toast wording', () => {
  it('says what changed and what stayed', () => {
    expect(
      resultMessage(
        res('CLOSE', [{ changed: 400, keptSold: 4 }, { changed: 12, keptSold: 2 }, { changed: 0 }]),
      ),
    ).toBe('Closed 412 seats on 3 dates. 6 sold seats keep their tickets.');
  });
  it('handles singular, hide and open', () => {
    expect(resultMessage(res('HIDE', [{ changed: 1, keptSold: 1 }]))).toBe(
      'Hid 1 seat on 1 date. 1 sold seat keep their tickets.'.replace(
        '1 sold seat keep',
        '1 sold seat keep',
      ),
    );
    expect(resultMessage(res('OPEN', [{ changed: 3 }]))).toBe('Opened 3 seats on 1 date.');
  });
  it('says so when nothing changed', () => {
    expect(resultMessage(res('CLOSE', [{ changed: 0 }]))).toMatch(/^Nothing changed/);
  });
  it('mentions held and other blocks', () => {
    const m = resultMessage(res('CLOSE', [{ changed: 2, keptHeld: 1, keptOtherBlock: 3 }]));
    expect(m).toContain('1 seat in checkout was left alone.');
    expect(m).toContain('3 seats blocked for other reasons were left alone.');
  });
  it('words restricted view', () => {
    expect(restrictedMessage(true, res('OPEN', [{ changed: 8 }]))).toBe(
      'Opened 8 restricted-view seats on 1 date.',
    );
    expect(restrictedMessage(false, res('CLOSE', [{ changed: 0 }]))).toBe(
      'No restricted-view seats needed changing.',
    );
  });
});

describe('bar and dates', () => {
  it('bar percentages sum to 100', () => {
    const sum = barParts(c({ onSale: 50, sold: 25, closed: 25 })).reduce((n, p) => n + p.pct, 0);
    expect(sum).toBe(100);
    expect(barParts(c({})).every((p) => p.pct === 0)).toBe(true);
  });
  it('offers only upcoming seated live dates', () => {
    const now = Date.parse('2026-12-10T00:00:00Z');
    const s = [
      { id: 'a', screenId: 'x', startsAt: '2026-12-20T10:00:00Z', status: 'SCHEDULED' },
      { id: 'b', screenId: null, startsAt: '2026-12-12T10:00:00Z', status: 'SCHEDULED' },
      { id: 'c', screenId: 'x', startsAt: '2026-12-01T10:00:00Z', status: 'SCHEDULED' },
      { id: 'd', screenId: 'x', startsAt: '2026-12-15T10:00:00Z', status: 'CANCELLED' },
      { id: 'e', screenId: 'x', startsAt: '2026-12-11T10:00:00Z', status: 'SCHEDULED' },
    ];
    expect(seatedDates(s, now).map((x) => x.id)).toEqual(['e', 'a']);
  });
});

describe('the part-sold line', () => {
  it('says nothing when no unit is part sold', () => {
    expect(partSoldNote(0)).toBeNull();
    expect(partSoldNote(undefined)).toBeNull();
  });
  it('says how many seats are not on sale because of it', () => {
    expect(partSoldNote(6)).toBe('6 seats are in part-sold boxes and not on sale.');
    expect(partSoldNote(1)).toBe('1 seat is in part-sold boxes and not on sale.');
  });
});
