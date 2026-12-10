import { SEAT_KIND_CODE, type LayoutDocument } from '@eticketsgo/shared-types';
import { rowLabel } from './room-plan';

/**
 * Reserved seating set up in one short box: in the event wizard, and on a new space.
 *
 * -- WHY THIS EXISTS -------------------------------------------------------------------------
 * Getting numbered seats for a new venue took five screens in two tabs. An organizer knows a
 * few things about their hall: how many seats, or how many rows of how many; how many aisles;
 * how the seats are numbered; which rows cost more; whether there is a balcony; and how many
 * wheelchair spaces. That is what this asks, with a sensible answer filled in for each, and it
 * draws the room before anything is built.
 *
 * Nothing here is a fixed size. The organizer's numbers are used as given; the only limits are
 * the layout format's own (`QUICK_LIMITS`), which every layout in the product shares.
 *
 * -- NOT A SECOND SEATING ENGINE ---------------------------------------------------------------
 * The output is the layout document the full designer saves (`saveLayoutDocument`), so a hall
 * made here opens in the designer for anything this box does not do, and is priced, sold and
 * booked by exactly the same code as every other layout.
 *
 * -- EXACTLY THE NUMBER ASKED ----------------------------------------------------------------
 * Given a seat count, a block of full rows rarely holds it exactly. The last row is shortened
 * from both ends; those positions are gaps, which nothing sells. 1,000 means 1,000. Aisles are
 * gaps too: drawn, but never a seat, never counted and never numbered.
 */

/** The layout format's own limits (`saveLayoutDocumentSchema`). */
export const QUICK_LIMITS = {
  /** Positions in one row, aisles included. */
  positionsPerRow: 200,
  /** Rows in one price level (one section). */
  rowsPerLevel: 120,
  /** Seats, aisles and gaps across the whole layout. */
  positions: 30_000,
  levels: 12,
  aisles: 3,
} as const;

/**
 * Above this many seats a layout must be published as blocks (`GRID_LAYOUT_MAX_SEATS` in the
 * API), which buyers open one at a time from an overview of the room.
 */
export const QUICK_GRID_MAX_SEATS = 2000;

/** Wider than deep, as a theatre or hall is. 1,000 seats comes out as 25 rows of 40. */
const ASPECT = 1.6;

/** One colour per level, front to back. The level is also written out, never colour alone. */
export const LEVEL_COLOURS = [
  '#7C3AED',
  '#0D9488',
  '#D97706',
  '#2563EB',
  '#DB2777',
  '#4B5563',
  '#059669',
  '#B45309',
  '#4F46E5',
  '#BE123C',
  '#0369A1',
  '#65A30D',
];

/** Names offered for N levels; the organizer can type anything. */
export function suggestedLevelNames(count: number): string[] {
  const sets: Record<number, string[]> = {
    1: ['Standard'],
    2: ['Premium', 'Standard'],
    3: ['VIP', 'Premium', 'Standard'],
  };
  return (
    sets[count] ??
    Array.from({ length: count }, (_unused, i) => (i === 0 ? 'VIP' : `Level ${i + 1}`))
  );
}

export type QuickNumbering = 'left' | 'right' | 'odd-even';

export const NUMBERING_CHOICES: { value: QuickNumbering; label: string }[] = [
  { value: 'left', label: '1, 2, 3 from the left' },
  { value: 'right', label: '1, 2, 3 from the right' },
  { value: 'odd-even', label: 'Odd numbers left, even numbers right' },
];

export interface QuickLevelSpec {
  /** Rows in this level. Left empty (null), the rows left over are shared out. */
  rows: number | null;
  /** Upstairs: drawn behind the floor and labelled Balcony. */
  balcony: boolean;
}

export interface QuickSeatingSpec {
  /** 'seats': give a total and the rows are worked out. 'rows': give rows and row length. */
  mode: 'seats' | 'rows';
  seats: number;
  rows: number;
  seatsPerRow: number;
  /** Aisles running front to back. 'auto' picks by row length. */
  aisles: 'auto' | number;
  numbering: QuickNumbering;
  /** Front to back. */
  levels: QuickLevelSpec[];
  /** Wheelchair spaces, each with a companion seat beside it, in the back rows. */
  wheelchairSpaces: number;
}

export function defaultQuickSpec(seats: number, levelCount = 1): QuickSeatingSpec {
  return {
    mode: 'seats',
    seats,
    rows: 10,
    seatsPerRow: 20,
    aisles: 'auto',
    numbering: 'left',
    levels: Array.from({ length: levelCount }, () => ({ rows: null, balcony: false })),
    wheelchairSpaces: 0,
  };
}

export interface QuickRow {
  label: string;
  /** One letter per position, the layout document's kind codes. */
  kinds: string;
  /** The number printed on each position; a gap gets a placeholder nobody sees. */
  labels: string[];
}

export interface QuickLevelPlan {
  level: number;
  balcony: boolean;
  rows: QuickRow[];
  /** Sellable places: seats, wheelchair spaces and companion seats. */
  seats: number;
  wheelchair: number;
}

export interface QuickSeatingPlan {
  /** Seats in a full row, aisles not counted. */
  seatsPerRow: number;
  /** Positions in a row, aisles included. */
  positions: number;
  /** 1-based positions of the aisles. */
  aisles: number[];
  rows: number;
  /** Every sellable place. */
  seats: number;
  wheelchair: number;
  levels: QuickLevelPlan[];
  /** Places the last row is short by, so a seat count comes out exact. */
  shortBy: number;
}

export type QuickPlanResult = { ok: true; plan: QuickSeatingPlan } | { ok: false; problem: string };

const S = SEAT_KIND_CODE.SEAT;
const G = SEAT_KIND_CODE.GAP;
const W = SEAT_KIND_CODE.WHEELCHAIR;
const C = SEAT_KIND_CODE.COMPANION;

/** Aisles for a row of `seats` when the organizer leaves it to us. */
export function autoAisles(seats: number): number {
  if (seats < 12) return 0;
  if (seats < 28) return 1;
  return 2;
}

/** Where the aisles fall: blocks of seats as equal as they can be. 1-based positions. */
export function aislePositions(seats: number, aisles: number): number[] {
  const blocks = aisles + 1;
  const out: number[] = [];
  let at = 0;
  for (let b = 0; b < aisles; b++) {
    at += Math.floor(seats / blocks) + (b < seats % blocks ? 1 : 0);
    out.push(at + b + 1);
  }
  return out;
}

const whole = (n: number) => Number.isInteger(n) && n >= 1;
const fmt = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, one: string, many = `${one}s`) => `${fmt(n)} ${n === 1 ? one : many}`;

/** The row length for `seats` places: as close to a theatre's shape as the count allows. */
function chooseWidth(
  seats: number,
  aisles: 'auto' | number,
  rowRoom: number,
): { width: number; rows: number } | null {
  let best: { width: number; rows: number; score: number } | null = null;
  for (let width = 1; width <= QUICK_LIMITS.positionsPerRow; width++) {
    const a = aisles === 'auto' ? autoAisles(width) : aisles;
    if (width + a > QUICK_LIMITS.positionsPerRow) break;
    if (a > 0 && width < a + 1) continue;
    const rows = Math.ceil(seats / width);
    if (rows > rowRoom) continue;
    if (rows * (width + a) > QUICK_LIMITS.positions) continue;
    const missing = rows * width - seats;
    const score = Math.abs(Math.log(width / rows / ASPECT)) + (missing / width) * 1.5;
    if (!best || score < best.score) best = { width, rows, score };
  }
  return best && { width: best.width, rows: best.rows };
}

/** How many rows each level gets: the organizer's numbers, the rest shared out front to back. */
function shareRows(levels: QuickLevelSpec[], rows: number): number[] | string {
  if (levels.some((l) => l.rows !== null && !whole(l.rows)))
    return 'Rows in a price level must be a whole number, 1 or more.';
  const fixed = levels.reduce((sum, l) => sum + (l.rows ?? 0), 0);
  const open = levels.filter((l) => l.rows === null).length;
  if (open === 0 && fixed !== rows)
    return `The price levels add up to ${plural(fixed, 'row')}, but the hall has ${fmt(rows)}. Leave one level's rows empty to give it the rest.`;
  if (open > 0 && fixed > rows - open)
    return `The price levels ask for ${plural(fixed, 'row')}, which leaves too few of the hall's ${fmt(rows)} for the levels left empty.`;
  const left = rows - fixed;
  const base = open ? Math.floor(left / open) : 0;
  const extra = open ? left % open : 0;
  let seen = 0;
  return levels.map((l) => {
    if (l.rows !== null) return l.rows;
    seen++;
    /* Extra rows go to the levels at the back, which are usually the cheaper ones. */
    return base + (seen > open - extra ? 1 : 0);
  });
}

/** Seat numbers for one row. Gaps are never numbered, so an aisle never skips a number. */
export function numberRow(kinds: string, numbering: QuickNumbering): string[] {
  const seatAt: number[] = [];
  for (let p = 0; p < kinds.length; p++) if (kinds[p] !== G) seatAt.push(p);
  /* Gaps still need a label for the format; nobody sees it and it can never clash with a number. */
  const labels = Array.from({ length: kinds.length }, (_u, p) => `x${p + 1}`);
  if (numbering === 'left') seatAt.forEach((p, i) => (labels[p] = String(i + 1)));
  else if (numbering === 'right') seatAt.forEach((p, i) => (labels[p] = String(seatAt.length - i)));
  else {
    /* Odd numbers on the left counting out from the middle, even numbers on the right. */
    const half = Math.ceil(seatAt.length / 2);
    seatAt.slice(0, half).forEach((p, i) => (labels[p] = String(2 * (half - i) - 1)));
    seatAt.slice(half).forEach((p, i) => (labels[p] = String(2 * (i + 1))));
  }
  return labels;
}

/**
 * Wheelchair spaces in the back rows, each with a companion seat on its inner side: at the two
 * ends of a row first (nearest a side door), then beside each aisle. Never on a gap.
 */
function placeWheelchairs(rows: string[][], spaces: number, aisles: number[]): number {
  let left = spaces;
  for (let r = rows.length - 1; r >= 0 && left > 0; r--) {
    const row = rows[r];
    const firstSeat = row.indexOf(S);
    const lastSeat = row.lastIndexOf(S);
    /* (space, companion) as 0-based indexes, outermost first. Aisle `a` is index a - 1. */
    const pairs: [number, number][] = [
      [firstSeat, firstSeat + 1],
      [lastSeat, lastSeat - 1],
      ...aisles.flatMap((a): [number, number][] => [
        [a - 2, a - 3],
        [a, a + 1],
      ]),
    ];
    for (const [space, companion] of pairs) {
      if (left === 0) break;
      if (row[space] !== S || row[companion] !== S) continue;
      row[space] = W;
      row[companion] = C;
      left--;
    }
  }
  return spaces - left;
}

/** The plan for a spec: every row of every level, numbered, with nothing left to guess. */
export function planQuickSeating(spec: QuickSeatingSpec): QuickPlanResult {
  const levelCount = spec.levels.length;
  if (levelCount < 1 || levelCount > QUICK_LIMITS.levels)
    return { ok: false, problem: `Use 1 to ${QUICK_LIMITS.levels} price levels.` };
  if (
    spec.aisles !== 'auto' &&
    (!Number.isInteger(spec.aisles) || spec.aisles < 0 || spec.aisles > QUICK_LIMITS.aisles)
  )
    return { ok: false, problem: `Use 0 to ${QUICK_LIMITS.aisles} aisles.` };
  if (!Number.isInteger(spec.wheelchairSpaces) || spec.wheelchairSpaces < 0)
    return { ok: false, problem: 'Wheelchair spaces must be a whole number, 0 or more.' };

  let width: number;
  let rows: number;
  let shortBy = 0;
  if (spec.mode === 'seats') {
    if (!whole(spec.seats))
      return { ok: false, problem: 'Enter how many seats, as a whole number.' };
    if (spec.seats > QUICK_LIMITS.positions)
      return {
        ok: false,
        problem: `One layout holds up to ${fmt(QUICK_LIMITS.positions)} places. For a bigger venue, design it in blocks in Venues & seating.`,
      };
    const allFixed = spec.levels.every((l) => l.rows !== null && whole(l.rows));
    if (allFixed) {
      /* Every level's rows given: the row length follows from the count. */
      rows = spec.levels.reduce((sum, l) => sum + (l.rows as number), 0);
      width = Math.ceil(spec.seats / rows);
    } else {
      const chosen = chooseWidth(spec.seats, spec.aisles, QUICK_LIMITS.rowsPerLevel * levelCount);
      if (!chosen)
        return {
          ok: false,
          problem: `${fmt(spec.seats)} seats do not fit in ${plural(levelCount, 'price level')}. Add a price level, or design the venue in blocks in Venues & seating.`,
        };
      ({ width, rows } = chosen);
    }
    shortBy = rows * width - spec.seats;
  } else {
    if (!whole(spec.rows)) return { ok: false, problem: 'Enter how many rows, as a whole number.' };
    if (!whole(spec.seatsPerRow))
      return { ok: false, problem: 'Enter the seats in a row, as a whole number.' };
    width = spec.seatsPerRow;
    rows = spec.rows;
  }

  const aisleCount = spec.aisles === 'auto' ? autoAisles(width) : spec.aisles;
  const positions = width + aisleCount;
  if (positions > QUICK_LIMITS.positionsPerRow)
    return {
      ok: false,
      problem: `A row can hold up to ${fmt(QUICK_LIMITS.positionsPerRow - aisleCount)} seats with ${plural(aisleCount, 'aisle')}. Use more rows.`,
    };
  if (aisleCount > 0 && width < aisleCount + 1)
    return { ok: false, problem: 'Too many aisles for rows this short.' };
  if (rows * positions > QUICK_LIMITS.positions)
    return {
      ok: false,
      problem: `One layout holds up to ${fmt(QUICK_LIMITS.positions)} places, aisles included. For a bigger venue, design it in blocks in Venues & seating.`,
    };
  if (rows < levelCount) return { ok: false, problem: 'Each price level needs at least one row.' };

  const shares = shareRows(spec.levels, rows);
  if (typeof shares === 'string') return { ok: false, problem: shares };
  if (shares.some((n) => n > QUICK_LIMITS.rowsPerLevel))
    return {
      ok: false,
      problem: `One price level can have up to ${QUICK_LIMITS.rowsPerLevel} rows. Add another price level.`,
    };

  const aisles = aislePositions(width, aisleCount);
  /* Kinds for every row, front to back. */
  const grid: string[][] = Array.from({ length: rows }, () =>
    Array.from({ length: positions }, (_u, p) => (aisles.includes(p + 1) ? G : S)),
  );
  /* Shorten the back row(s) from both ends until the count is the number asked. */
  for (let r = rows - 1, owed = shortBy; owed > 0 && r >= 0; r--) {
    const seatIdx = grid[r].flatMap((k, p) => (k === S ? [p] : []));
    const take = Math.min(owed, seatIdx.length - 1);
    const fromLeft = Math.floor(take / 2);
    for (const p of [
      ...seatIdx.slice(0, fromLeft),
      ...seatIdx.slice(seatIdx.length - (take - fromLeft)),
    ])
      grid[r][p] = G;
    owed -= take;
    if (r === 0 && owed > 0)
      return { ok: false, problem: `${fmt(spec.seats)} seats do not fill these rows. Use fewer.` };
  }
  const wheelchair = placeWheelchairs(grid, spec.wheelchairSpaces, aisles);
  if (wheelchair < spec.wheelchairSpaces)
    return {
      ok: false,
      problem: `Only ${plural(wheelchair, 'wheelchair space')} fit in this hall. Use fewer.`,
    };

  const levels: QuickLevelPlan[] = [];
  let next = 0;
  spec.levels.forEach((l, level) => {
    const levelRows: QuickRow[] = [];
    for (let i = 0; i < shares[level]; i++, next++) {
      const kinds = grid[next].join('');
      levelRows.push({ label: rowLabel(next), kinds, labels: numberRow(kinds, spec.numbering) });
    }
    const all = levelRows.map((r) => r.kinds).join('');
    levels.push({
      level,
      balcony: l.balcony,
      rows: levelRows,
      seats: all.length - (all.split(G).length - 1),
      wheelchair: all.split(W).length - 1,
    });
  });

  return {
    ok: true,
    plan: {
      seatsPerRow: width,
      positions,
      aisles,
      rows,
      seats: levels.reduce((sum, l) => sum + l.seats, 0),
      wheelchair,
      levels,
      shortBy,
    },
  };
}

export interface QuickLevelInput {
  name: string;
  priceMinor: number;
}

/** The API template a quick layout's draft starts from; its contents are then replaced. */
export function quickDraftTemplate(plan: QuickSeatingPlan): 'AUDITORIUM' | 'PROSCENIUM' {
  return plan.seats > QUICK_GRID_MAX_SEATS ? 'PROSCENIUM' : 'AUDITORIUM';
}

/** Most seats in one block, so a buyer's phone never loads a whole stadium tier at once. */
export const QUICK_BLOCK_SEATS = 1000;

interface QuickBlock {
  level: QuickLevelPlan;
  rows: QuickRow[];
  /** Where it falls in its level: 0 of 1 for a level that is one block. */
  part: number;
  parts: number;
}

/** Each level as one block, or front-to-back bands of whole rows of at most QUICK_BLOCK_SEATS. */
function quickBlocks(plan: QuickSeatingPlan, split: boolean): QuickBlock[] {
  return plan.levels.flatMap((level) => {
    const groups: QuickRow[][] = [];
    let seats = 0;
    for (const row of level.rows) {
      const n = [...row.kinds].filter((k) => k !== G).length;
      if (groups.length === 0 || (split && seats > 0 && seats + n > QUICK_BLOCK_SEATS)) {
        groups.push([]);
        seats = 0;
      }
      groups[groups.length - 1].push(row);
      seats += n;
    }
    return groups.map((rows, part) => ({ level, rows, part, parts: groups.length }));
  });
}

/*
  Block outlines, in the PROSCENIUM template's frame (stage at y 60 to 140, the room 1,000
  across): each block a band behind the last, deeper for more rows, with a narrow break between
  blocks and a wider one before a balcony.
*/
function blockOutlines(blocks: QuickBlock[], rows: number): [number, number][][] {
  const top = 200;
  const room = 680;
  const breakBefore = (b: QuickBlock, i: number) =>
    i === 0 ? 0 : b.part === 0 && b.level.balcony ? 40 : 8;
  const breaks = blocks.reduce((sum, b, i) => sum + breakBefore(b, i), 0);
  const perRow = (room - breaks) / rows;
  let y = top;
  return blocks.map((b, i) => {
    y += breakBefore(b, i);
    const h = Math.max(12, Math.round(perRow * b.rows.length));
    const shape: [number, number][] = [
      [100, y],
      [900, y],
      [900, y + h],
      [100, y + h],
    ];
    y += h;
    return shape;
  });
}

/**
 * The plan as a layout document, ready for `saveLayoutDocument`: one ticket category per price
 * level, every seat numbered, gaps written as gaps. Up to QUICK_GRID_MAX_SEATS it is one section
 * per level; above, each level is cut into blocks buyers open one at a time.
 */
export function quickLayoutDocument(
  plan: QuickSeatingPlan,
  levels: QuickLevelInput[],
  name: string,
): LayoutDocument {
  const split = quickDraftTemplate(plan) === 'PROSCENIUM';
  const blocks = quickBlocks(plan, split);
  const outlines = split ? blockOutlines(blocks, plan.rows) : [];
  return {
    name,
    categories: plan.levels.map((lp) => ({
      key: `level-${lp.level + 1}`,
      name: levels[lp.level].name.trim(),
      colorHex: LEVEL_COLOURS[lp.level % LEVEL_COLOURS.length],
      priceMinor: levels[lp.level].priceMinor,
      priceSuggested: false,
      regulatoryClass: null,
    })),
    sections: blocks.map((b, i) => {
      const shape = split ? outlines[i] : null;
      const level = levels[b.level.level].name.trim();
      const labels = b.rows.map((r) => r.label);
      return {
        name: b.parts === 1 ? level : `${level} ${rowRange(labels)}`,
        categoryKey: `level-${b.level.level + 1}`,
        shape,
        labelX: shape ? 500 : null,
        labelY: shape ? Math.round((shape[0][1] + shape[2][1]) / 2) : null,
        tier: b.level.balcony ? 'Balcony' : null,
        rotationDeg: 0,
        rows: b.rows.map((r) => ({ label: r.label, kinds: r.kinds, labels: r.labels })),
      };
    }),
    zones: [],
  };
}

/** "Rows A to Y" / "Row A". */
export function rowRange(labels: string[]): string {
  if (labels.length === 0) return '';
  if (labels.length === 1) return `Row ${labels[0]}`;
  return `Rows ${labels[0]} to ${labels[labels.length - 1]}`;
}

/** The drawing's caption: "25 rows of 40 seats, 2 aisles, 1,000 seats in all." */
export function planSummary(plan: QuickSeatingPlan): string {
  const aisles = plan.aisles.length ? plural(plan.aisles.length, 'aisle') : 'no aisle';
  const wc = plan.wheelchair
    ? `, ${plural(plan.wheelchair, 'wheelchair space')} with companion seats`
    : '';
  return `${plural(plan.rows, 'row')} of ${fmt(plan.seatsPerRow)} seats, ${aisles}, ${fmt(plan.seats)} seats in all${wc}.`;
}
