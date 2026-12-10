import { describe, expect, it } from 'vitest';
import { saveLayoutDocumentSchema } from '@eticketsgo/validation';
import { seatKindFromCode } from '@eticketsgo/shared-types';
import {
  QUICK_BLOCK_SEATS,
  QUICK_GRID_MAX_SEATS,
  QUICK_LIMITS,
  aislePositions,
  defaultQuickSpec,
  numberRow,
  planQuickSeating,
  quickDraftTemplate,
  quickLayoutDocument,
  rowRange,
  type QuickSeatingPlan,
  type QuickSeatingSpec,
} from './quick-seating';

function plan(spec: Partial<QuickSeatingSpec>): QuickSeatingPlan {
  const r = planQuickSeating({ ...defaultQuickSpec(1000), ...spec });
  if (!r.ok) throw new Error(r.problem);
  return r.plan;
}

function doc(p: QuickSeatingPlan) {
  const levels = p.levels.map((_l, i) => ({ name: `Level ${i + 1}`, priceMinor: 1000 * (i + 1) }));
  return quickLayoutDocument(p, levels, 'Rows of seats');
}

/** Sellable places in a document exactly as the API counts them: every position but a gap. */
function sellable(d: ReturnType<typeof doc>): number {
  return d.sections
    .flatMap((s) => s.rows)
    .reduce((n, r) => n + [...r.kinds].filter((k) => seatKindFromCode(k) !== 'GAP').length, 0);
}

function seatLabels(d: ReturnType<typeof doc>, row: string): string[] {
  const r = d.sections.flatMap((s) => s.rows).find((x) => x.label === row)!;
  return r.labels!.filter((_l, p) => seatKindFromCode(r.kinds[p]) !== 'GAP');
}

describe('planQuickSeating: any size, exactly the number asked', () => {
  it('1,000 seats: 25 rows of 40 with two aisles', () => {
    const p = plan({});
    expect(p.rows).toBe(25);
    expect(p.seatsPerRow).toBe(40);
    expect(p.aisles).toEqual([15, 29]);
    expect(p.seats).toBe(1000);
  });

  it.each([1, 7, 12, 99, 150, 333, 501, 1000, 1999, 2000, 2001, 4321, 8888, 15_000, 29_000])(
    '%i seats come out exact and the document passes the API schema, in 1 to 4 levels',
    (seats) => {
      for (let levels = 1; levels <= 4; levels++) {
        const r = planQuickSeating(defaultQuickSpec(seats, levels));
        if (!r.ok) {
          /* Only a hall too small to give every level a row may refuse. */
          expect(seats < levels * 4 || seats > levels * QUICK_LIMITS.rowsPerLevel * 190).toBe(true);
          continue;
        }
        const d = doc(r.plan);
        expect(saveLayoutDocumentSchema.safeParse(d).success).toBe(true);
        expect(sellable(d)).toBe(seats);
        expect(r.plan.seats).toBe(seats);
      }
    },
  );

  it('rows x seats per row is used exactly as given, however irregular', () => {
    const p = plan({ mode: 'rows', rows: 7, seatsPerRow: 23, aisles: 1 });
    expect(p.rows).toBe(7);
    expect(p.seatsPerRow).toBe(23);
    expect(p.seats).toBe(161);
    expect(p.positions).toBe(24);
  });

  it('every level can be given its own number of rows; the rest are shared out', () => {
    const p = plan({
      seats: 600,
      levels: [
        { rows: 3, balcony: false },
        { rows: null, balcony: false },
        { rows: null, balcony: false },
      ],
    });
    expect(p.levels[0].rows).toHaveLength(3);
    expect(p.levels[1].rows.length + p.levels[2].rows.length).toBe(p.rows - 3);
    expect(p.levels[2].rows.length).toBeGreaterThanOrEqual(p.levels[1].rows.length);
    expect(p.levels.reduce((n, l) => n + l.seats, 0)).toBe(600);
  });

  it('all levels fixed: the rows add up to the hall, and the row length follows', () => {
    const p = plan({
      seats: 450,
      levels: [
        { rows: 2, balcony: false },
        { rows: 8, balcony: false },
        { rows: 5, balcony: true },
      ],
    });
    expect(p.rows).toBe(15);
    expect(p.seatsPerRow).toBe(30);
    expect(p.seats).toBe(450);
    expect(doc(p).sections[2].tier).toBe('Balcony');
  });

  it('refuses rows that do not add up, in words', () => {
    const r = planQuickSeating({
      ...defaultQuickSpec(100),
      mode: 'rows',
      rows: 10,
      seatsPerRow: 10,
      levels: [
        { rows: 4, balcony: false },
        { rows: 4, balcony: false },
      ],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toMatch(/add up to 8 rows, but the hall has 10/);
  });

  it('refuses more than one layout can hold, and points at the designer', () => {
    const r = planQuickSeating(defaultQuickSpec(QUICK_LIMITS.positions + 1));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toMatch(/Venues & seating/);
  });

  it('refuses bad input', () => {
    expect(planQuickSeating(defaultQuickSpec(0)).ok).toBe(false);
    expect(planQuickSeating(defaultQuickSpec(1.5)).ok).toBe(false);
    expect(planQuickSeating({ ...defaultQuickSpec(100), aisles: 9 }).ok).toBe(false);
    expect(planQuickSeating({ ...defaultQuickSpec(100), levels: [] }).ok).toBe(false);
    expect(planQuickSeating({ ...defaultQuickSpec(100), wheelchairSpaces: -1 }).ok).toBe(false);
  });
});

describe('aisles are gaps: drawn, never sold, never numbered', () => {
  it('splits a row into blocks as equal as they can be', () => {
    expect(aislePositions(40, 2)).toEqual([15, 29]);
    expect(aislePositions(20, 1)).toEqual([11]);
    expect(aislePositions(10, 0)).toEqual([]);
  });

  it('seat numbers run on across an aisle with no number skipped', () => {
    const d = doc(plan({ mode: 'rows', rows: 2, seatsPerRow: 20, aisles: 1 }));
    expect(seatLabels(d, 'A')).toEqual(Array.from({ length: 20 }, (_u, i) => String(i + 1)));
  });

  it('a shortened last row keeps whole numbering from 1', () => {
    const p = plan({ seats: 95, mode: 'seats' });
    const d = doc(p);
    const last = d.sections[0].rows.at(-1)!.label;
    const labels = seatLabels(d, last);
    expect(labels[0]).toBe('1');
    expect(labels).toHaveLength(new Set(labels).size);
  });
});

describe('numbering schemes', () => {
  const kinds = 'SSSGSSS';
  it('left to right, right to left, odd/even from the middle', () => {
    const seats = (l: string[]) => l.filter((_x, p) => kinds[p] !== 'G');
    expect(seats(numberRow(kinds, 'left'))).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(seats(numberRow(kinds, 'right'))).toEqual(['6', '5', '4', '3', '2', '1']);
    expect(seats(numberRow(kinds, 'odd-even'))).toEqual(['5', '3', '1', '2', '4', '6']);
  });

  it('every seat in every row has a unique number, whichever scheme', () => {
    for (const numbering of ['left', 'right', 'odd-even'] as const) {
      const d = doc(plan({ seats: 777, numbering, wheelchairSpaces: 4 }));
      for (const r of d.sections.flatMap((s) => s.rows)) {
        expect(new Set(r.labels).size).toBe(r.labels!.length);
      }
      expect(saveLayoutDocumentSchema.safeParse(d).success).toBe(true);
    }
  });
});

describe('wheelchair spaces', () => {
  it('sit in the back row with a companion seat beside each, and still count as places', () => {
    const p = plan({ seats: 1000, wheelchairSpaces: 4 });
    expect(p.wheelchair).toBe(4);
    expect(p.seats).toBe(1000);
    const back = p.levels.at(-1)!.rows.at(-1)!.kinds;
    const all = p.levels.flatMap((l) => l.rows.map((r) => r.kinds)).join('');
    expect((all.match(/W/g) ?? []).length).toBe(4);
    expect((all.match(/C/g) ?? []).length).toBe(4);
    expect(back).toMatch(/W/);
    /* Every space has its companion right next to it. */
    for (const r of p.levels.flatMap((l) => l.rows)) {
      [...r.kinds].forEach((k, i) => {
        if (k === 'W') expect([r.kinds[i - 1], r.kinds[i + 1]]).toContain('C');
      });
    }
  });

  it('never on an aisle; more than fit is refused', () => {
    const p = plan({ mode: 'rows', rows: 1, seatsPerRow: 10, aisles: 0, wheelchairSpaces: 2 });
    expect(p.levels[0].rows[0].kinds).toBe('WCSSSSSSCW');
    const r = planQuickSeating({
      ...defaultQuickSpec(10),
      mode: 'rows',
      rows: 1,
      seatsPerRow: 10,
      aisles: 0,
      wheelchairSpaces: 3,
    });
    expect(r.ok).toBe(false);
  });
});

describe('quickLayoutDocument', () => {
  it('one category and one section per level, priced as given', () => {
    const p = plan({
      seats: 1000,
      levels: [
        { rows: 3, balcony: false },
        { rows: null, balcony: false },
      ],
    });
    const d = quickLayoutDocument(
      p,
      [
        { name: 'VIP', priceMinor: 250000 },
        { name: 'Standard', priceMinor: 50000 },
      ],
      'Rows of seats',
    );
    expect(d.categories.map((c) => [c.name, c.priceMinor])).toEqual([
      ['VIP', 250000],
      ['Standard', 50000],
    ]);
    expect(d.sections.map((s) => s.name)).toEqual(['VIP', 'Standard']);
    expect(d.sections[0].rows.map((r) => r.label)).toEqual(['A', 'B', 'C']);
  });

  it(`up to ${QUICK_GRID_MAX_SEATS} seats is one plan; above, blocks with outlines`, () => {
    const small = plan({ seats: QUICK_GRID_MAX_SEATS });
    expect(quickDraftTemplate(small)).toBe('AUDITORIUM');
    expect(doc(small).sections.every((s) => s.shape === null)).toBe(true);
    const big = plan({
      seats: 5000,
      levels: [
        { rows: null, balcony: false },
        { rows: null, balcony: true },
      ],
    });
    expect(quickDraftTemplate(big)).toBe('PROSCENIUM');
    const d = doc(big);
    expect(d.sections.every((s) => s.shape && s.shape.length === 4)).toBe(true);
    /* Bands do not overlap, front to back. */
    expect(d.sections[0].shape![2][1]).toBeLessThan(d.sections[1].shape![0][1]);
  });

  it('a big level is cut into blocks of at most 1,000 seats, every seat kept', () => {
    const big = plan({ seats: 12_000 });
    const d = doc(big);
    expect(d.sections.length).toBeGreaterThan(1);
    expect(new Set(d.sections.map((s) => s.name)).size).toBe(d.sections.length);
    for (const s of d.sections) {
      const seats = s.rows.reduce((n, r) => n + [...r.kinds].filter((k) => k !== 'G').length, 0);
      expect(seats).toBeLessThanOrEqual(QUICK_BLOCK_SEATS);
      expect(s.categoryKey).toBe('level-1');
    }
    expect(sellable(d)).toBe(12_000);
    expect(saveLayoutDocumentSchema.safeParse(d).success).toBe(true);
  });

  it('rowRange', () => {
    expect(rowRange(['A'])).toBe('Row A');
    expect(rowRange(['A', 'B', 'C'])).toBe('Rows A to C');
    expect(rowRange([])).toBe('');
  });
});

describe('performance', () => {
  it('plans the largest layout in well under a second', () => {
    const t = performance.now();
    const p = plan({
      seats: 29_000,
      levels: [
        { rows: null, balcony: false },
        { rows: null, balcony: false },
        { rows: null, balcony: true },
      ],
    });
    doc(p);
    expect(performance.now() - t).toBeLessThan(1000);
  });
});
