/**
 * Where each seat of a block sits, in seat units, for every way a block can be drawn.
 *
 * One function so the organizer's designer and the buyer's seat map draw the same room:
 * - ROWS: straight rows, front row first; `offsetHalf` shifts a row by half seats (staggered
 *   rows), `curveDeg` bends every row along concentric arcs around the stage (a curved
 *   auditorium). Seats keep one seat of spacing along the arc, so back rows are wider.
 * - TABLES: each row is a round table, its seats around it; tables in a grid.
 * - BOXES / BOOTHS: each row is a box (or booth), its seats in short lines inside it; boxes in
 *   a line, wrapping.
 *
 * Positions are a picture only. Which seat is which never depends on them.
 */

export type Arrangement = 'ROWS' | 'TABLES' | 'BOXES' | 'BOOTHS';

export interface GeometryRow {
  /** Positions in the row, front to back of the row, gaps included (they keep their space). */
  positions: number;
  offsetHalf?: number;
}

export interface PlacedSeat {
  row: number;
  position: number;
  x: number;
  y: number;
}

/** The outline of a unit sold together (a table or a box), for drawing it under its seats. */
export interface UnitOutline {
  row: number;
  kind: 'TABLE' | 'BOX';
  cx: number;
  cy: number;
  /** Radius for a table; half width and half height for a box. */
  r: number;
  hw: number;
  hh: number;
}

export interface BlockGeometry {
  seats: PlacedSeat[];
  units: UnitOutline[];
  /** Bounding box, so a caller can scale the block to fit. */
  width: number;
  height: number;
}

/** Seats per line inside a box or booth. */
const BOX_LINE = 4;

export function blockGeometry(
  rows: GeometryRow[],
  opts: {
    arrangement?: Arrangement;
    curveDeg?: number;
    /**
     * The most seat units wide a block of tables, boxes or booths may be drawn: more of them wrap
     * onto the next line instead of running past the edge of a phone. Absent, they sit as before
     * (the designer scrolls). A single unit wider than this is still drawn whole.
     */
    maxWidthUnits?: number;
  } = {},
): BlockGeometry {
  const arrangement = opts.arrangement ?? 'ROWS';
  const placed =
    arrangement === 'TABLES'
      ? tables(rows, opts.maxWidthUnits)
      : arrangement === 'BOXES' || arrangement === 'BOOTHS'
        ? boxes(rows, opts.maxWidthUnits)
        : straightOrCurved(rows, opts.curveDeg ?? 0);
  return normalise(placed);
}

/**
 * The same picture turned clockwise by `turns` quarter turns (a buyer rotating the plan).
 * Seats keep their row and position, so which seat is which never changes; only where it is
 * drawn does. A box's half width and height swap on a quarter turn; a table is round.
 */
export function rotateGeometry(g: BlockGeometry, turns: number): BlockGeometry {
  const q = ((Math.round(turns) % 4) + 4) % 4;
  if (q === 0 || g.seats.length === 0) return g;
  const { width: w, height: h } = g;
  const move = (x: number, y: number): [number, number] =>
    q === 1 ? [h - y, x] : q === 2 ? [w - x, h - y] : [y, w - x];
  const odd = q % 2 === 1;
  return {
    seats: g.seats.map((s) => {
      const [x, y] = move(s.x, s.y);
      return { ...s, x, y };
    }),
    units: g.units.map((u) => {
      const [cx, cy] = move(u.cx, u.cy);
      return { ...u, cx, cy, hw: odd ? u.hh : u.hw, hh: odd ? u.hw : u.hh };
    }),
    width: odd ? h : w,
    height: odd ? w : h,
  };
}

function straightOrCurved(
  rows: GeometryRow[],
  curveDeg: number,
): { seats: PlacedSeat[]; units: UnitOutline[] } {
  const widest = Math.max(1, ...rows.map((r) => r.positions));
  const seats: PlacedSeat[] = [];
  const curve = Math.min(180, Math.max(0, curveDeg)) * (Math.PI / 180);
  rows.forEach((row, ri) => {
    const shift = (row.offsetHalf ?? 0) / 2;
    for (let p = 0; p < row.positions; p += 1) {
      // Centred on the block's axis so rows of different lengths line up in the middle.
      const along = p - (row.positions - 1) / 2 + shift;
      if (curve <= 0.001) {
        seats.push({ row: ri, position: p, x: along + (widest - 1) / 2, y: ri });
        continue;
      }
      // The front row spans `curve` radians; each row behind is one unit further out.
      const r0 = Math.max(1, (widest - 1) / curve);
      const r = r0 + ri;
      const theta = along / r;
      seats.push({ row: ri, position: p, x: r * Math.sin(theta), y: r * Math.cos(theta) - r0 });
    }
  });
  return { seats, units: [] };
}

function tables(
  rows: GeometryRow[],
  maxWidthUnits?: number,
): { seats: PlacedSeat[]; units: UnitOutline[] } {
  const radius = (n: number) => Math.max(0.8, (n * 1.1) / (2 * Math.PI));
  const biggest = Math.max(0.8, ...rows.map((r) => radius(r.positions)));
  const pitch = 2 * (biggest + 1) + 0.5;
  const square = Math.max(1, Math.ceil(Math.sqrt(rows.length)));
  // A table's footprint is its pitch less the gap, so `n` tables are n * pitch - 0.5 wide.
  const fitting =
    maxWidthUnits === undefined ? square : Math.max(1, Math.floor((maxWidthUnits + 0.5) / pitch));
  const perLine = Math.min(square, fitting);
  const seats: PlacedSeat[] = [];
  const units: UnitOutline[] = [];
  rows.forEach((row, ri) => {
    const cx = (ri % perLine) * pitch;
    const cy = Math.floor(ri / perLine) * pitch;
    const tr = radius(row.positions);
    units.push({ row: ri, kind: 'TABLE', cx, cy, r: tr, hw: tr, hh: tr });
    for (let p = 0; p < row.positions; p += 1) {
      // Seat 1 at the top (towards the stage), then clockwise.
      const a = (2 * Math.PI * p) / Math.max(1, row.positions) - Math.PI / 2;
      seats.push({
        row: ri,
        position: p,
        x: cx + (tr + 0.7) * Math.cos(a),
        y: cy + (tr + 0.7) * Math.sin(a),
      });
    }
  });
  return { seats, units };
}

function boxes(
  rows: GeometryRow[],
  maxWidthUnits?: number,
): { seats: PlacedSeat[]; units: UnitOutline[] } {
  const seats: PlacedSeat[] = [];
  const units: UnitOutline[] = [];
  const perLine = Math.max(1, Math.min(8, rows.length));
  let x = 0;
  let lineTop = 0;
  let lineHeight = 0;
  let inLine = 0;
  rows.forEach((row, ri) => {
    const cols = Math.min(BOX_LINE, Math.max(1, row.positions));
    const lines = Math.max(1, Math.ceil(row.positions / BOX_LINE));
    const w = cols + 0.6;
    const h = lines + 0.6;
    // A new line after `perLine` boxes, or when the next one would run past the width allowed.
    const full = inLine >= perLine || (maxWidthUnits !== undefined && x + w > maxWidthUnits);
    if (ri > 0 && inLine > 0 && full) {
      x = 0;
      inLine = 0;
      lineTop += lineHeight + 1;
      lineHeight = 0;
    }
    inLine += 1;
    units.push({
      row: ri,
      kind: 'BOX',
      cx: x + w / 2,
      cy: lineTop + h / 2,
      r: 0,
      hw: w / 2,
      hh: h / 2,
    });
    for (let p = 0; p < row.positions; p += 1) {
      seats.push({
        row: ri,
        position: p,
        x: x + 0.8 + (p % BOX_LINE),
        y: lineTop + 0.8 + Math.floor(p / BOX_LINE),
      });
    }
    x += w + 0.8;
    lineHeight = Math.max(lineHeight, h);
  });
  return { seats, units };
}

/** Moves everything so the top-left is at (0, 0) with half a seat of margin. */
function normalise(g: { seats: PlacedSeat[]; units: UnitOutline[] }): BlockGeometry {
  if (g.seats.length === 0) return { seats: [], units: [], width: 0, height: 0 };
  const xs = [...g.seats.map((s) => s.x), ...g.units.flatMap((u) => [u.cx - u.hw, u.cx + u.hw])];
  const ys = [...g.seats.map((s) => s.y), ...g.units.flatMap((u) => [u.cy - u.hh, u.cy + u.hh])];
  const minX = Math.min(...xs) - 0.5;
  const minY = Math.min(...ys) - 0.5;
  return {
    seats: g.seats.map((s) => ({ ...s, x: s.x - minX, y: s.y - minY })),
    units: g.units.map((u) => ({ ...u, cx: u.cx - minX, cy: u.cy - minY })),
    width: Math.max(...xs) - minX + 0.5,
    height: Math.max(...ys) - minY + 0.5,
  };
}
