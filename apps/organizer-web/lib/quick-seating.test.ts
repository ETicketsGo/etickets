import { describe, expect, it } from 'vitest';
import { generateSeatMapSchema } from '@eticketsgo/validation';
import { planQuickSeating, quickSeatMapBody, rowRange } from './quick-seating';

/** Sellable seats in a body exactly as the API will count them: positions minus GAPs. */
function sellable(body: ReturnType<typeof quickSeatMapBody>): number {
  let n = 0;
  for (const s of body.sections) {
    const gaps = (s.seatKinds ?? []).reduce((acc, k) => acc + k.seats.length, 0);
    n += s.rowLabels.length * s.seatsPerRow - gaps;
  }
  return n;
}

function plan(capacity: number, levels: number) {
  const r = planQuickSeating(capacity, levels);
  if (!r.ok) throw new Error(r.problem);
  return r.plan;
}

describe('planQuickSeating', () => {
  it('lays 1,000 seats out as 25 rows of 40 with a centre aisle', () => {
    const p = plan(1000, 1);
    expect(p).toMatchObject({ rows: 25, seatsPerRow: 40, positions: 41, aisle: 21, seats: 1000 });
    expect(p.lastRowGaps).toEqual([]);
  });

  it.each([1, 7, 50, 99, 150, 333, 1000, 1001, 1999, 2320])(
    'builds exactly %i seats, valid for the API, with 1 to 3 levels',
    (capacity) => {
      for (const levels of [1, 2, 3]) {
        if (capacity < levels) continue;
        const r = planQuickSeating(capacity, levels);
        expect(r.ok).toBe(true);
        if (!r.ok) continue;
        const names = ['Premium', 'Standard', 'Economy'].slice(0, levels);
        const body = quickSeatMapBody(
          r.plan,
          names.map((name, i) => ({ name, priceMinor: 1000 * (levels - i) })),
          'Main hall',
        );
        expect(generateSeatMapSchema.safeParse(body).success).toBe(true);
        expect(sellable(body)).toBe(capacity);
        expect(r.plan.levels.reduce((a, l) => a + l.seats, 0)).toBe(capacity);
      }
    },
  );

  it('splits rows front to back, extra rows to the back', () => {
    const p = plan(1000, 3);
    const counts = p.levels.map((l) => l.rowLabels.length);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
    expect(counts[0]).toBeLessThanOrEqual(counts[2]);
    expect(p.levels[0].rowLabels[0]).toBe('A');
  });

  it('never puts an empty end-of-row position on the aisle', () => {
    for (const c of [101, 517, 1003]) {
      const p = plan(c, 1);
      if (p.aisle !== null) expect(p.lastRowGaps).not.toContain(p.aisle);
    }
  });

  it('says what to do when the room is too big for the levels chosen', () => {
    const r = planQuickSeating(5000, 1);
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.problem).toMatch(/Add a price level/);
    expect(planQuickSeating(5000, 3).ok).toBe(true);
  });

  it('refuses nonsense', () => {
    expect(planQuickSeating(0, 1).ok).toBe(false);
    expect(planQuickSeating(12.5, 1).ok).toBe(false);
    expect(planQuickSeating(2, 3).ok).toBe(false);
  });
});

describe('rowRange', () => {
  it('names one row or a range', () => {
    expect(rowRange(['A'])).toBe('Row A');
    expect(rowRange(['A', 'B', 'C'])).toBe('Rows A to C');
  });
});
