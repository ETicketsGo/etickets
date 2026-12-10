import { describe, expect, it } from 'vitest';
import { blockGeometry } from './seat-geometry';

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
