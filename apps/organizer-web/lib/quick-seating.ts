import { rowLabel } from './room-plan';

/**
 * Reserved seating set up inside the event wizard, from three answers: how many seats, and the
 * price levels from the front of the room to the back.
 *
 * -- WHY THIS EXISTS -------------------------------------------------------------------------
 * Getting numbered seats for a new venue took five screens in two tabs: Venues, New space (which
 * asked for the venue again), the space page, the layout gallery, then back to the wizard to
 * press "Check again". An organizer with a 1,000-seat theatre knows two things - it seats 1,000
 * and the front rows cost more - and that is all this asks. Everything else (rows, row width, the
 * aisle) is worked out here and drawn, so they can see what will be built before it is.
 *
 * The full designer in Venues & seating is still there for rooms that are not a block of rows.
 *
 * -- EXACTLY THE NUMBER ASKED --------------------------------------------------------------
 * A block of full rows rarely holds exactly the number asked. Rounding up would sell seats the
 * room does not have; rounding down would leave chairs unsold. The row width is chosen to make
 * the count come out even where it can, and where it cannot, the last row is shortened from
 * both ends (those positions are written as GAP, which nothing sells). 1,000 means 1,000.
 */

/** Straight from `generateSeatMapSchema`: rows and row width per section, sections per map. */
export const QUICK_MAX_ROWS_PER_LEVEL = 40;
export const QUICK_MAX_POSITIONS = 60;
export const QUICK_MAX_LEVELS = 6;
/** Wider than deep, as a theatre or hall is. 1,000 seats comes out as 25 rows of 40. */
const ASPECT = 1.6;
/** Rows this wide get one aisle down the middle. */
const AISLE_FROM = 12;

/** One colour per level, front to back. Kind is also written out, never colour alone. */
export const LEVEL_COLOURS = ['#7C3AED', '#0D9488', '#D97706', '#2563EB', '#DB2777', '#4B5563'];

/** Names offered for N levels; the organizer can type anything. */
export function suggestedLevelNames(count: number): string[] {
  const sets: Record<number, string[]> = {
    1: ['Standard'],
    2: ['Premium', 'Standard'],
    3: ['Premium', 'Standard', 'Economy'],
  };
  return (
    sets[count] ??
    Array.from({ length: count }, (_unused, i) => (i === 0 ? 'Premium' : `Level ${i + 1}`))
  );
}

export interface QuickLevelPlan {
  /** Index into the organizer's levels, front first. */
  level: number;
  rowLabels: string[];
  /** Sellable seats in this level. */
  seats: number;
}

export interface QuickSeatingPlan {
  /** Seats in a full row (aisle not counted). */
  seatsPerRow: number;
  /** Positions in a row, the aisle included. What the API calls `seatsPerRow`. */
  positions: number;
  /** 1-based position of the aisle, or null for a narrow room. */
  aisle: number | null;
  rows: number;
  /** Always the number asked. */
  seats: number;
  levels: QuickLevelPlan[];
  /** Positions left empty at the two ends of the last row so the count is exact. */
  lastRowGaps: number[];
}

export type QuickPlanResult = { ok: true; plan: QuickSeatingPlan } | { ok: false; problem: string };

function aisleFor(seatsPerRow: number): number | null {
  return seatsPerRow >= AISLE_FROM ? Math.floor(seatsPerRow / 2) + 1 : null;
}

/**
 * Rows and row width for `capacity` seats split into `levelCount` price levels.
 *
 * Every candidate width is scored on how far the block is from a theatre's proportions, with a
 * heavier penalty for a short last row: an even count is worth a slightly squarer room.
 */
export function planQuickSeating(capacity: number, levelCount: number): QuickPlanResult {
  if (!Number.isInteger(capacity) || capacity < 1)
    return { ok: false, problem: 'Enter how many seats, as a whole number.' };
  if (!Number.isInteger(levelCount) || levelCount < 1 || levelCount > QUICK_MAX_LEVELS)
    return { ok: false, problem: `Use 1 to ${QUICK_MAX_LEVELS} price levels.` };
  if (capacity < levelCount)
    return { ok: false, problem: 'Each price level needs at least one seat.' };

  let best: { width: number; rows: number; score: number } | null = null;
  for (let width = 1; width <= QUICK_MAX_POSITIONS; width++) {
    const positions = width + (aisleFor(width) === null ? 0 : 1);
    if (positions > QUICK_MAX_POSITIONS) break;
    const rows = Math.ceil(capacity / width);
    if (rows < levelCount) continue;
    if (Math.ceil(rows / levelCount) > QUICK_MAX_ROWS_PER_LEVEL) continue;
    const missing = rows * width - capacity;
    const shapeMiss = Math.abs(Math.log(width / rows / ASPECT));
    const score = shapeMiss + (missing / width) * 1.5;
    if (!best || score < best.score) best = { width, rows, score };
  }
  if (!best) {
    const most = QUICK_MAX_ROWS_PER_LEVEL * levelCount * (QUICK_MAX_POSITIONS - 1);
    return {
      ok: false,
      problem:
        capacity > most
          ? `Up to ${most.toLocaleString('en-US')} seats fit in ${levelCount} price level${levelCount === 1 ? '' : 's'}. Add a price level, or design a bigger venue in Venues & seating.`
          : 'This number of seats cannot be laid out in rows here. Try one price level fewer.',
    };
  }

  const { width, rows } = best;
  const aisle = aisleFor(width);
  const missing = rows * width - capacity;

  /* Equal shares of rows, front to back; any extra rows go to the cheaper levels at the back. */
  const base = Math.floor(rows / levelCount);
  const extra = rows % levelCount;
  const levels: QuickLevelPlan[] = [];
  let next = 0;
  for (let level = 0; level < levelCount; level++) {
    const count = base + (level >= levelCount - extra ? 1 : 0);
    const rowLabels = Array.from({ length: count }, (_unused, i) => rowLabel(next + i));
    next += count;
    levels.push({ level, rowLabels, seats: count * width });
  }
  levels[levels.length - 1].seats -= missing;

  /* The last row's empty positions, split between its two ends, never on the aisle. */
  const seatPositions = Array.from(
    { length: width + (aisle === null ? 0 : 1) },
    (_u, i) => i + 1,
  ).filter((p) => p !== aisle);
  const left = Math.floor(missing / 2);
  const lastRowGaps = [
    ...seatPositions.slice(0, left),
    ...seatPositions.slice(seatPositions.length - (missing - left)),
  ];

  return {
    ok: true,
    plan: {
      seatsPerRow: width,
      positions: width + (aisle === null ? 0 : 1),
      aisle,
      rows,
      seats: capacity,
      levels,
      lastRowGaps,
    },
  };
}

export interface QuickLevelInput {
  name: string;
  priceMinor: number;
}

/** The body for `POST /screens/:id/seatmap`: one section and one ticket category per level. */
export function quickSeatMapBody(
  plan: QuickSeatingPlan,
  levels: QuickLevelInput[],
  mapName: string,
) {
  const lastLevel = plan.levels.length - 1;
  return {
    name: mapName,
    sections: plan.levels.map((lp) => {
      const level = levels[lp.level];
      const seatKinds: { rowLabel: string; seats: number[]; kind: 'GAP' }[] = [];
      for (const label of lp.rowLabels) {
        const gaps = [
          ...(plan.aisle === null ? [] : [plan.aisle]),
          ...(lp.level === lastLevel && label === lp.rowLabels[lp.rowLabels.length - 1]
            ? plan.lastRowGaps
            : []),
        ].sort((a, b) => a - b);
        if (gaps.length) seatKinds.push({ rowLabel: label, seats: gaps, kind: 'GAP' });
      }
      return {
        name: level.name.trim(),
        categoryName: level.name.trim(),
        colorHex: LEVEL_COLOURS[lp.level % LEVEL_COLOURS.length],
        basePriceMinor: level.priceMinor,
        rowLabels: lp.rowLabels,
        seatsPerRow: plan.positions,
        ...(seatKinds.length ? { seatKinds } : {}),
      };
    }),
  };
}

/** "Rows A to Y" / "Row A". */
export function rowRange(labels: string[]): string {
  if (labels.length === 0) return '';
  if (labels.length === 1) return `Row ${labels[0]}`;
  return `Rows ${labels[0]} to ${labels[labels.length - 1]}`;
}
