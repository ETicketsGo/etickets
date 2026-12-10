import {
  LANDMARK_KINDS,
  ROW_OFFSET_MAX_HALVES,
  SEAT_KIND_CODE,
  WHOLE_ROW_MAX_SEATS,
  type LandmarkKind,
  type LayoutDocument,
  type LayoutDocumentLandmark,
  type LayoutDocumentSection,
  type SectionArrangement,
} from '@eticketsgo/shared-types';
import { CANVAS, boxOf, freeSpot, rectangle, type Pt } from './block-geometry';
import { addBlock, seatsInRow, uniqueName } from './layout-editor';
import { numberRow, type QuickNumbering } from './quick-seating';

/**
 * The seat designer's phase-2 operations: renumbering, staggered and curved rows, tables, boxes
 * and booths, and landmarks on the plan. Pure, like `layout-editor.ts`: each takes a document and
 * returns the next one, so undo is the previous document and a test can say what a room becomes.
 */

function copy(doc: LayoutDocument): LayoutDocument {
  return {
    ...doc,
    categories: doc.categories.map((c) => ({ ...c })),
    sections: doc.sections.map((s) => ({ ...s, rows: s.rows.map((r) => ({ ...r })) })),
    zones: doc.zones.map((z) => ({ ...z })),
    ...(doc.landmarks
      ? { landmarks: doc.landmarks.map((l) => ({ ...l, shape: l.shape.map(([x, y]) => [x, y]) })) }
      : {}),
  };
}

// -- Numbering ---------------------------------------------------------------------------

export const NUMBERING_OPTIONS: { value: QuickNumbering; label: string }[] = [
  { value: 'left', label: 'Left to right (1, 2, 3...)' },
  { value: 'right', label: 'Right to left (1 is on the right)' },
  { value: 'odd-even', label: 'Odd on one side, even on the other' },
];

/**
 * Number the seats of some rows. Aisles (gaps) are skipped, so a number is never lost to one;
 * they keep an unseen label. "Start at" shifts every number (not used for odd and even, which
 * is always 1, 3, 5 and 2, 4, 6).
 */
export function renumberRows(
  doc: LayoutDocument,
  rows: { s: number; r: number }[],
  numbering: QuickNumbering,
  start = 1,
): LayoutDocument {
  const next = copy(doc);
  const first = Math.max(1, Math.min(9000, Math.floor(start) || 1));
  for (const { s, r } of rows) {
    const row = next.sections[s]?.rows[r];
    if (!row) continue;
    const labels = numberRow(row.kinds, numbering);
    row.labels =
      numbering === 'odd-even' || first === 1
        ? labels
        : labels.map((l) => (/^\d+$/.test(l) ? String(Number(l) + first - 1) : l));
  }
  return next;
}

/** Every row of a section, as row references. */
export const rowsOfSection = (doc: LayoutDocument, s: number) =>
  (doc.sections[s]?.rows ?? []).map((_row, r) => ({ s, r }));

// -- Staggered and curved rows ---------------------------------------------------------------

const clampHalf = (n: number) =>
  Math.max(-ROW_OFFSET_MAX_HALVES, Math.min(ROW_OFFSET_MAX_HALVES, Math.round(n)));

/** Shift rows sideways by half seats (negative is left). Zero removes the shift. */
export function shiftRows(
  doc: LayoutDocument,
  rows: { s: number; r: number }[],
  deltaHalves: number,
): LayoutDocument {
  const next = copy(doc);
  for (const { s, r } of rows) {
    const row = next.sections[s]?.rows[r];
    if (!row) continue;
    const to = clampHalf((row.offsetHalf ?? 0) + deltaHalves);
    if (to === 0) delete row.offsetHalf;
    else row.offsetHalf = to;
  }
  return next;
}

/** Stagger every other row by half a seat, or put all rows back in line. */
export function staggerSection(doc: LayoutDocument, s: number, on: boolean): LayoutDocument {
  const next = copy(doc);
  next.sections[s]?.rows.forEach((row, r) => {
    if (on && r % 2 === 1) row.offsetHalf = 1;
    else delete row.offsetHalf;
  });
  return next;
}

export const isStaggered = (section: LayoutDocumentSection) =>
  section.rows.some((r) => (r.offsetHalf ?? 0) !== 0);

export const CURVE_CHOICES = [
  { deg: 0, label: 'Straight' },
  { deg: 30, label: 'Gentle (30 degrees)' },
  { deg: 60, label: 'Medium (60 degrees)' },
  { deg: 90, label: 'Strong (90 degrees)' },
] as const;

/** Bend a block's rows through an arc of 0 to 180 degrees. Zero is straight. */
export function setCurve(doc: LayoutDocument, s: number, deg: number): LayoutDocument {
  const next = copy(doc);
  const section = next.sections[s];
  if (!section) return doc;
  const d = Math.max(0, Math.min(180, Math.round(Number.isFinite(deg) ? deg : 0)));
  if (d === 0) delete section.curveDeg;
  else section.curveDeg = d;
  return next;
}

// -- Tables, boxes and booths ------------------------------------------------------------

export const ARRANGEMENT_OPTIONS: { value: SectionArrangement; label: string }[] = [
  { value: 'ROWS', label: 'Rows of seats' },
  { value: 'TABLES', label: 'Tables' },
  { value: 'BOXES', label: 'Boxes' },
  { value: 'BOOTHS', label: 'Booths' },
];

const UNIT_WORD: Record<SectionArrangement, string> = {
  ROWS: 'Row',
  TABLES: 'Table',
  BOXES: 'Box',
  BOOTHS: 'Booth',
};

export const arrangementOf = (section: Pick<LayoutDocumentSection, 'arrangement'>) =>
  section.arrangement ?? 'ROWS';

/** "Row", "Table", "Box" or "Booth": what each row of the block is. */
export const unitWord = (section: Pick<LayoutDocumentSection, 'arrangement'>) =>
  UNIT_WORD[arrangementOf(section)];

/** What a row is called on screen: "Row C", "Table 4". */
export const rowTitle = (
  section: Pick<LayoutDocumentSection, 'arrangement'>,
  row: { label: string },
) => `${unitWord(section)} ${row.label}`;

/** Boxes and booths are normally sold whole; tables are normally sold by the seat. */
export const defaultSoldWhole = (arrangement: SectionArrangement) =>
  arrangement === 'BOXES' || arrangement === 'BOOTHS';

/** Draw a block as rows, tables, boxes or booths, with the usual selling rule for it. */
export function setArrangement(
  doc: LayoutDocument,
  s: number,
  arrangement: SectionArrangement,
): LayoutDocument {
  const next = copy(doc);
  const section = next.sections[s];
  if (!section) return doc;
  if (arrangement === 'ROWS') {
    delete section.arrangement;
    delete section.soldWhole;
  } else {
    section.arrangement = arrangement;
    section.soldWhole = defaultSoldWhole(arrangement);
  }
  return next;
}

export function setSoldWhole(doc: LayoutDocument, s: number, whole: boolean): LayoutDocument {
  const next = copy(doc);
  const section = next.sections[s];
  if (!section) return doc;
  if (whole) section.soldWhole = true;
  else delete section.soldWhole;
  return next;
}

/** Units too big to sell whole, in the person's words. The server refuses the same. */
export function wholeProblems(section: LayoutDocumentSection): string[] {
  if (!section.soldWhole) return [];
  const word = unitWord(section).toLowerCase();
  return section.rows
    .filter((r) => seatsInRow(r) > WHOLE_ROW_MAX_SEATS)
    .map(
      (r) =>
        `${rowTitle(section, r)} of ${section.name} has ${seatsInRow(r)} seats. A ${word} sold whole can hold at most ${WHOLE_ROW_MAX_SEATS}. Turn off "Sell each one as a whole" or take seats off.`,
    );
}

export interface NewUnits {
  kind: 'TABLES' | 'BOXES';
  count: number;
  seatsEach: number;
  categoryKey: string;
  name?: string;
}

/** Why units cannot be added as asked, or null. */
export function newUnitsProblem(doc: LayoutDocument, units: NewUnits): string | null {
  const word = units.kind === 'TABLES' ? 'tables' : 'boxes';
  if (!Number.isInteger(units.count) || units.count < 1 || units.count > 120)
    return `Add 1 to 120 ${word}.`;
  if (!Number.isInteger(units.seatsEach) || units.seatsEach < 1 || units.seatsEach > 200)
    return 'Each one needs 1 to 200 seats.';
  if (defaultSoldWhole(units.kind) && units.seatsEach > WHOLE_ROW_MAX_SEATS)
    return `A box sold whole can hold at most ${WHOLE_ROW_MAX_SEATS} seats.`;
  if (!doc.categories.some((c) => c.key === units.categoryKey)) return 'Choose a ticket category.';
  if (doc.sections.length >= 400) return 'A layout can have at most 400 blocks.';
  return null;
}

/**
 * Add a block of tables or boxes: one row for each, numbered 1, 2, 3. A new box block is sold
 * whole; a table block is sold by the seat (turn it on in the block's settings).
 */
export function addUnits(
  doc: LayoutDocument,
  units: NewUnits,
  focal: Pt[] | null,
): { doc: LayoutDocument; index: number } {
  if (newUnitsProblem(doc, units)) return { doc, index: -1 };
  const word = units.kind === 'TABLES' ? 'Tables' : 'Boxes';
  const name =
    (units.name ?? '').trim() ||
    uniqueName(
      doc.sections.map((s) => s.name),
      word,
    );
  const made = addBlock(
    doc,
    {
      name,
      shape: { kind: 'RECTANGLE' },
      rows: units.count,
      seatsPerRow: Math.min(units.seatsEach, 40),
      categoryKey: units.categoryKey,
    },
    focal,
  );
  if (made.index < 0) return made;
  const next = copy(made.doc);
  const section = next.sections[made.index];
  section.arrangement = units.kind;
  if (defaultSoldWhole(units.kind)) section.soldWhole = true;
  section.rows = section.rows.map((_row, i) => ({
    label: String(i + 1),
    kinds: SEAT_KIND_CODE.SEAT.repeat(units.seatsEach),
  }));
  return { doc: next, index: made.index };
}

// -- Landmarks ----------------------------------------------------------------------------

export const LANDMARK_LABEL: Record<LandmarkKind, string> = {
  ENTRANCE: 'Entrance',
  EXIT: 'Exit',
  WALKWAY: 'Walkway',
  STAIRS: 'Stairs',
  STAGE: 'Stage',
  BAR: 'Bar',
  TOILETS: 'Toilets',
  OTHER: 'Other',
};

export const LANDMARK_CHOICES = LANDMARK_KINDS.map((kind) => ({
  value: kind,
  label: LANDMARK_LABEL[kind],
}));

/** How big a new landmark is, and where it likes to go. The plan is 1000 across. */
const LANDMARK_SIZE: Record<LandmarkKind, [number, number]> = {
  ENTRANCE: [140, 40],
  EXIT: [140, 40],
  WALKWAY: [60, 260],
  STAIRS: [80, 80],
  STAGE: [300, 70],
  BAR: [160, 60],
  TOILETS: [90, 70],
  OTHER: [100, 60],
};
const LANDMARK_SPOT: Record<LandmarkKind, Pt> = {
  ENTRANCE: [500, 960],
  EXIT: [60, 500],
  WALKWAY: [940, 500],
  STAIRS: [880, 880],
  STAGE: [500, 50],
  BAR: [150, 900],
  TOILETS: [880, 100],
  OTHER: [500, 500],
};

export const LANDMARK_MIN = 10;
export const LANDMARK_MAX = 100;

/** A landmark's rectangle on the plan. */
export function landmarkRect(l: Pick<LayoutDocumentLandmark, 'shape'>) {
  const b = boxOf(l.shape as Pt[]);
  return { x: b.minX, y: b.minY, w: b.maxX - b.minX, h: b.maxY - b.minY };
}

function rectLandmark(
  kind: LandmarkKind,
  label: string,
  r: { x: number; y: number; w: number; h: number },
): LayoutDocumentLandmark {
  const w = Math.max(LANDMARK_MIN, Math.min(CANVAS, Math.round(r.w)));
  const h = Math.max(LANDMARK_MIN, Math.min(CANVAS, Math.round(r.h)));
  const x = Math.max(0, Math.min(CANVAS - w, Math.round(r.x)));
  const y = Math.max(0, Math.min(CANVAS - h, Math.round(r.y)));
  return {
    kind,
    label,
    shape: [
      [x, y],
      [x + w, y],
      [x + w, y + h],
      [x, y + h],
    ],
    labelX: Math.round(x + w / 2),
    labelY: Math.round(y + h / 2),
  };
}

/** Add a landmark on empty ground near where such a thing usually is. */
export function addLandmark(doc: LayoutDocument, kind: LandmarkKind): LayoutDocument {
  const existing = doc.landmarks ?? [];
  if (existing.length >= LANDMARK_MAX) return doc;
  const [w, h] = LANDMARK_SIZE[kind];
  const taken = [
    ...doc.sections
      .filter((s) => Array.isArray(s.shape) && s.shape.length >= 3)
      .map((s) => s.shape as Pt[]),
    ...existing.map((l) => l.shape as Pt[]),
  ];
  const spot = freeSpot(rectangle(0, 0, w, h), taken, LANDMARK_SPOT[kind]);
  const b = boxOf(spot);
  const label = uniqueName(
    existing.map((l) => l.label),
    LANDMARK_LABEL[kind],
  );
  const next = copy(doc);
  next.landmarks = [...existing, rectLandmark(kind, label, { x: b.minX, y: b.minY, w, h })];
  return next;
}

/** Change a landmark's kind, name or rectangle. */
export function updateLandmark(
  doc: LayoutDocument,
  index: number,
  patch: Partial<{ kind: LandmarkKind; label: string; x: number; y: number; w: number; h: number }>,
): LayoutDocument {
  const current = doc.landmarks?.[index];
  if (!current) return doc;
  const rect = { ...landmarkRect(current), ...pickRect(patch) };
  const made = rectLandmark(patch.kind ?? current.kind, patch.label ?? current.label, rect);
  const next = copy(doc);
  next.landmarks![index] = made;
  return next;
}

function pickRect(p: Partial<{ x: number; y: number; w: number; h: number }>) {
  const out: Partial<{ x: number; y: number; w: number; h: number }> = {};
  for (const k of ['x', 'y', 'w', 'h'] as const)
    if (p[k] !== undefined && Number.isFinite(p[k])) out[k] = p[k];
  return out;
}

export function removeLandmark(doc: LayoutDocument, index: number): LayoutDocument {
  if (!doc.landmarks?.[index]) return doc;
  const next = copy(doc);
  next.landmarks = next.landmarks!.filter((_l, i) => i !== index);
  return next;
}

/** Problems with the phase-2 parts of a document, in the person's words. */
export function phase2Problems(doc: LayoutDocument): string[] {
  const out: string[] = [];
  for (const s of doc.sections) out.push(...wholeProblems(s));
  for (const l of doc.landmarks ?? []) if (!l.label.trim()) out.push('Give every landmark a name.');
  return [...new Set(out)];
}
