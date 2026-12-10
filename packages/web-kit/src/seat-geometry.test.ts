import { describe, expect, it } from 'vitest';
import { blockGeometry, rotateGeometry } from './seat-geometry';

const dist = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y);

describe('blockGeometry', () => {
  it('straight rows: one seat apart, rows one apart, front row first', () => {
    const g = blockGeometry([{ positions: 4 }, { positions: 4 }]);
    const [a, b] = g.seats;
    expect(dist(a, b)).toBeCloseTo(1);
    expect(g.seats[4].y - g.seats[0].y).toBeCloseTo(1);
    expect(g.width).toBeCloseTo(4);
    expect(g.height).toBeCloseTo(2);
  });

  it('a staggered row moves by half a seat and nothing else', () => {
    const g = blockGeometry([{ positions: 4 }, { positions: 4, offsetHalf: 1 }]);
    expect(g.seats[4].x - g.seats[0].x).toBeCloseTo(0.5);
    expect(g.seats[5].x - g.seats[4].x).toBeCloseTo(1);
  });

  it('curved rows keep seat spacing along the arc and wrap around the stage', () => {
    const g = blockGeometry([{ positions: 11 }, { positions: 11 }], { curveDeg: 90 });
    const front = g.seats.filter((s) => s.row === 0);
    for (let i = 1; i < front.length; i += 1) {
      expect(dist(front[i - 1], front[i])).toBeGreaterThan(0.95);
      expect(dist(front[i - 1], front[i])).toBeLessThan(1.01);
    }
    // Rows wrap around the stage: the ends of a row come forward, closer to it than the middle.
    expect(front[0].y).toBeLessThan(front[5].y);
    expect(front[10].y).toBeCloseTo(front[0].y);
    // The back row is behind the front row at the centre.
    const back = g.seats.filter((s) => s.row === 1);
    expect(back[5].y - front[5].y).toBeCloseTo(1);
  });

  it('a table seats everyone around it, no two seats on top of each other', () => {
    const g = blockGeometry([{ positions: 8 }, { positions: 6 }, { positions: 10 }], {
      arrangement: 'TABLES',
    });
    expect(g.units).toHaveLength(3);
    expect(g.units.every((u) => u.kind === 'TABLE')).toBe(true);
    for (let i = 0; i < g.seats.length; i += 1) {
      for (let j = i + 1; j < g.seats.length; j += 1) {
        expect(dist(g.seats[i], g.seats[j])).toBeGreaterThan(0.6);
      }
    }
    const t0 = g.units[0];
    for (const s of g.seats.filter((x) => x.row === 0)) {
      expect(dist(s, { x: t0.cx, y: t0.cy })).toBeCloseTo(t0.r + 0.7);
    }
  });

  it('boxes hold their seats inside them and never overlap', () => {
    const g = blockGeometry(
      Array.from({ length: 10 }, () => ({ positions: 6 })),
      { arrangement: 'BOXES' },
    );
    expect(g.units).toHaveLength(10);
    for (const s of g.seats) {
      const u = g.units[s.row];
      expect(Math.abs(s.x - u.cx)).toBeLessThanOrEqual(u.hw);
      expect(Math.abs(s.y - u.cy)).toBeLessThanOrEqual(u.hh);
    }
    for (let i = 0; i < g.units.length; i += 1) {
      for (let j = i + 1; j < g.units.length; j += 1) {
        const a = g.units[i];
        const b = g.units[j];
        const apart = Math.abs(a.cx - b.cx) >= a.hw + b.hw || Math.abs(a.cy - b.cy) >= a.hh + b.hh;
        expect(apart).toBe(true);
      }
    }
  });

  it('everything starts at the top-left and fits its bounding box, for any size', () => {
    for (const arrangement of ['ROWS', 'TABLES', 'BOXES', 'BOOTHS'] as const) {
      for (const n of [1, 7, 40]) {
        const g = blockGeometry(
          Array.from({ length: n }, (_, i) => ({ positions: 1 + (i % 12), offsetHalf: i % 2 })),
          { arrangement, curveDeg: arrangement === 'ROWS' ? 60 : 0 },
        );
        for (const s of g.seats) {
          expect(s.x).toBeGreaterThanOrEqual(0);
          expect(s.y).toBeGreaterThanOrEqual(0);
          expect(s.x).toBeLessThanOrEqual(g.width);
          expect(s.y).toBeLessThanOrEqual(g.height);
        }
      }
    }
  });
});

describe('a block fits the width it is given', () => {
  const rows = (n: number, positions: number) => Array.from({ length: n }, () => ({ positions }));
  const inside = (g: ReturnType<typeof blockGeometry>) => {
    for (const s of g.seats) {
      expect(s.x).toBeGreaterThan(0);
      expect(s.y).toBeGreaterThan(0);
      expect(s.x).toBeLessThan(g.width);
      expect(s.y).toBeLessThan(g.height);
    }
    // Every outline, whole: a box or table never leaves the drawing.
    for (const u of g.units) {
      expect(u.cx - u.hw).toBeGreaterThanOrEqual(0);
      expect(u.cy - u.hh).toBeGreaterThanOrEqual(0);
      expect(u.cx + u.hw).toBeLessThanOrEqual(g.width + 1e-9);
      expect(u.cy + u.hh).toBeLessThanOrEqual(g.height + 1e-9);
    }
  };

  it('wraps boxes onto the next line instead of running past the edge', () => {
    const open = blockGeometry(rows(4, 6), { arrangement: 'BOXES' });
    expect(open.width).toBeGreaterThan(20);
    for (const limit of [9, 12, 18]) {
      const g = blockGeometry(rows(4, 6), { arrangement: 'BOXES', maxWidthUnits: limit });
      expect(g.width).toBeLessThanOrEqual(limit + 1);
      expect(g.seats).toHaveLength(24);
      inside(g);
    }
  });

  it('draws one box per line when only one fits, and never drops a box', () => {
    const g = blockGeometry(rows(3, 4), { arrangement: 'BOOTHS', maxWidthUnits: 1 });
    expect(g.units).toHaveLength(3);
    expect(new Set(g.units.map((u) => u.cx)).size).toBe(1);
    inside(g);
  });

  it('wraps tables to the width and keeps every seat and outline inside the bounds', () => {
    const g = blockGeometry(rows(9, 6), { arrangement: 'TABLES', maxWidthUnits: 10 });
    expect(g.width).toBeLessThanOrEqual(11);
    expect(g.units).toHaveLength(9);
    inside(g);
  });

  it('keeps every seat of curved and staggered rows inside the bounds', () => {
    const g = blockGeometry(
      Array.from({ length: 6 }, (_, i) => ({ positions: 10 + 2 * i, offsetHalf: i % 2 })),
      { curveDeg: 70 },
    );
    expect(g.seats).toHaveLength(10 + 12 + 14 + 16 + 18 + 20);
    inside(g);
  });
});

describe('rotateGeometry', () => {
  const g = blockGeometry(
    Array.from({ length: 4 }, (_, i) => ({ positions: i % 2 ? 6 : 4 })),
    { arrangement: 'BOXES' },
  );

  it('turns a quarter: width and height swap, no seat leaves the drawing, ids are the same', () => {
    for (const turns of [1, 2, 3]) {
      const r = rotateGeometry(g, turns);
      expect(r.seats).toHaveLength(g.seats.length);
      const odd = turns % 2 === 1;
      expect(r.width).toBeCloseTo(odd ? g.height : g.width);
      expect(r.height).toBeCloseTo(odd ? g.width : g.height);
      r.seats.forEach((s, i) => {
        expect([s.row, s.position]).toEqual([g.seats[i].row, g.seats[i].position]);
        expect(s.x).toBeGreaterThan(0);
        expect(s.x).toBeLessThan(r.width);
        expect(s.y).toBeGreaterThan(0);
        expect(s.y).toBeLessThan(r.height);
      });
      for (const u of r.units) {
        expect(u.cx - u.hw).toBeGreaterThanOrEqual(-1e-9);
        expect(u.cx + u.hw).toBeLessThanOrEqual(r.width + 1e-9);
        expect(u.cy - u.hh).toBeGreaterThanOrEqual(-1e-9);
        expect(u.cy + u.hh).toBeLessThanOrEqual(r.height + 1e-9);
      }
    }
  });

  it('four quarter turns are the picture it started as; a zero turn is the very same one', () => {
    expect(rotateGeometry(g, 0)).toBe(g);
    const back = rotateGeometry(rotateGeometry(rotateGeometry(rotateGeometry(g, 1), 1), 1), 1);
    back.seats.forEach((s, i) => {
      expect(s.x).toBeCloseTo(g.seats[i].x);
      expect(s.y).toBeCloseTo(g.seats[i].y);
    });
  });

  it('keeps a seat beside the same neighbours (a turn does not move seats relative to each other)', () => {
    const r = rotateGeometry(g, 1);
    const d = (a: { x: number; y: number }, b: { x: number; y: number }) =>
      Math.hypot(a.x - b.x, a.y - b.y);
    expect(d(r.seats[0], r.seats[1])).toBeCloseTo(d(g.seats[0], g.seats[1]));
  });
});
