'use client';

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  Accessibility,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  Minus,
  MonitorPlay,
  Plus,
  RotateCw,
  ScanLine,
} from 'lucide-react';
import {
  seatGroupName,
  seatInDirection,
  wholeUnitName,
  wholeUnitOpen,
  type SeatDirection,
  type SelectableSeat,
} from './seat-selection';
import { blockGeometry, rotateGeometry, type BlockGeometry } from './seat-geometry';
import type { SeatLayout } from './api';

type Section = SeatLayout['sections'][number];
type Row = Section['rows'][number];

/**
 * A block is drawn from the shared geometry when it is curved or is tables, boxes or booths,
 * and always once the buyer has turned the plan (a turned row has no flex layout to fall back on).
 */
const usesGeometry = (section: Section, turns = 0) =>
  turns % 4 !== 0 ||
  (section.curveDeg ?? 0) > 0 ||
  section.arrangement === 'TABLES' ||
  section.arrangement === 'BOXES' ||
  section.arrangement === 'BOOTHS';

/** The block's picture: where every seat and every table or box outline goes. */
interface PlacedBlock {
  geometry: BlockGeometry;
  /** Seat id to its place, in seat units. */
  at: Map<string, { x: number; y: number }>;
  /** Each row's first seat, where a curved row's letter is written. */
  rowStart: Map<number, { x: number; y: number }>;
  /** Quarter turns clockwise the plan has been rotated by. */
  turns: number;
}

/** Seat units a seat is drawn at, with the gap before it, at the smallest size a seat is drawn. */
const BASE_SEAT = 28;

function placeBlock(section: Section, turns = 0, maxWidthUnits?: number): PlacedBlock {
  const arrangement = section.arrangement ?? 'ROWS';
  const sorted = section.rows.map((row) => [...row.seats].sort((a, b) => a.colIndex - b.colIndex));
  // Rows of seats keep their gaps (an aisle keeps its space); a table or box is just its seats.
  const byColumn = arrangement === 'ROWS';
  // Columns may count from 0 or 1; the block's first column is where position 0 sits.
  const base = Math.min(Infinity, ...sorted.flatMap((seats) => seats.map((seat) => seat.colIndex)));
  const rowSpecs = sorted.map((seats, i) => ({
    positions: byColumn
      ? Math.max(0, ...seats.map((seat) => seat.colIndex - base + 1))
      : seats.length,
    offsetHalf: section.rows[i].offsetHalf,
  }));
  const drawn = (widest?: number) =>
    blockGeometry(rowSpecs, { arrangement, curveDeg: section.curveDeg, maxWidthUnits: widest });
  let upright = drawn(maxWidthUnits);
  if (
    turns % 2 !== 0 &&
    maxWidthUnits !== undefined &&
    (arrangement === 'BOXES' || arrangement === 'BOOTHS' || arrangement === 'TABLES')
  ) {
    // Turned a quarter, the block's height is what runs across the screen: lay it out wide and
    // short enough that its turned width fits, instead of tall (which would turn into wide).
    for (let widest = 4.6; widest <= 80 && upright.height > maxWidthUnits; widest += 0.8) {
      const trial = drawn(widest);
      if (trial.height < upright.height || widest === 4.6) upright = trial;
    }
  }
  const geometry = rotateGeometry(upright, turns);
  const at = new Map<string, { x: number; y: number }>();
  const rowStart = new Map<number, { x: number; y: number }>();
  const byKey = new Map(
    geometry.seats.map((placed) => [`${placed.row}:${placed.position}`, placed]),
  );
  sorted.forEach((seats, ri) => {
    seats.forEach((seat, index) => {
      const placed = byKey.get(`${ri}:${byColumn ? seat.colIndex - base : index}`);
      if (!placed) return;
      at.set(seat.id, { x: placed.x, y: placed.y });
      if (index === 0) rowStart.set(ri, { x: placed.x, y: placed.y });
    });
  });
  return { geometry, at, rowStart, turns: ((turns % 4) + 4) % 4 };
}

/** Multipliers on the fitted seat size. Index 1 is "fit". */
const ZOOM_STEPS = [0.75, 1, 1.3, 1.6, 1.9] as const;
const FIT_STEP = 1;

const ARROWS: Record<string, SeatDirection> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
};

const CLOCKWISE: SeatDirection[] = ['up', 'right', 'down', 'left'];

/**
 * The row-wise direction an arrow key means once the plan is turned `turns` quarter turns
 * clockwise: with the plan turned a quarter, "right" on screen is "up" a row on the plan.
 */
export function arrowOnTurnedPlan(direction: SeatDirection, turns: number): SeatDirection {
  const at = CLOCKWISE.indexOf(direction);
  return CLOCKWISE[(((at - turns) % 4) + 4) % 4];
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

const isAccessible = (kind: string) => kind === 'WHEELCHAIR' || kind === 'COMPANION';

/**
 * The words the seat map uses, passed in.
 *
 * The map lives here so the organizer's "preview as buyer" can draw the very component a buyer
 * sees, and web-kit has no translation runtime. The storefront passes its translated strings;
 * anything else may use the English defaults below.
 */
export interface BuyerSeatMapLabels {
  screenThisWay: string;
  stageThisWay: string;
  fieldThisWay: string;
  zoomIn: string;
  zoomOut: string;
  zoomReset: string;
  /** The button that turns the plan a quarter turn. Optional; English by default. */
  rotate?: string;
  mapLabel: string;
  mapInstructions: string;
  seatName: (name: string) => string;
  priceFrom: (price: string) => string;
  /** The word before a table, box or booth's number. Optional; English by default. */
  unitWords?: { TABLES: string; BOXES: string; BOOTHS: string };
  /** Said with each seat of a unit sold whole: "Box 2, 6 seats, sold together". */
  soldTogether?: (unit: string, count: number) => string;
}

/** The storefront's English copy, for callers with no translations of their own. */
export const BUYER_SEAT_MAP_LABELS_EN: BuyerSeatMapLabels = {
  screenThisWay: 'Screen this way',
  stageThisWay: 'Stage this way',
  fieldThisWay: 'Field this way',
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  zoomReset: 'Fit seats to the screen',
  rotate: 'Rotate the plan a quarter turn',
  mapLabel: 'Seat map',
  mapInstructions: 'Use the arrow keys to move between available seats, and Enter to choose one.',
  seatName: (name) => `Seat ${name}`,
  priceFrom: (price) => `From ${price}`,
  unitWords: { TABLES: 'Table', BOXES: 'Box', BOOTHS: 'Booth' },
  soldTogether: (unit, count) => `${unit}, ${count} seats, sold together`,
};

/**
 * How the map is painted. `classic` is the app's existing look (the organizer's preview and
 * every page not yet on the brand layer). `stage` is the storefront's brand look
 * (docs/design/DESIGN-SYSTEM.md): the map sits on the stage tone, chosen seats are the marigold
 * light, and its classes resolve only inside `data-brand="customer"` with
 * `data-brand-tone="stage"`. Only class names differ; every seat, label and state is the same.
 */
/** Where the stage is once the plan is turned clockwise this many quarter turns. */
const STAGE_SIDE = ['top', 'right', 'bottom', 'left'] as const;

export type BuyerSeatMapAppearance = 'classic' | 'stage';

export const SEAT_MAP_LOOK = {
  classic: {
    zoom: 'flex h-8 w-8 items-center justify-center rounded-md border border-border-input bg-background-surface text-text-secondary hover:text-action-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-40',
    scroller:
      'overflow-auto overscroll-x-contain rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
    screen:
      'mx-auto h-1.5 w-[88%] rounded-t-[100%] bg-gradient-to-b from-action-primary/60 to-transparent',
    screenLabel:
      'mt-1 flex items-center justify-center gap-1.5 text-brand-eyebrow uppercase text-text-muted',
    sectionRule: 'mb-2.5 flex items-center gap-2 border-b border-border pb-1.5',
    sectionName: 'text-brand-eyebrow uppercase text-text-secondary',
    sectionPrice: 'tabular-nums text-text-primary',
    sectionTier: 'font-medium normal-case tracking-normal text-text-muted',
    rowLabel:
      'sticky left-0 z-10 shrink-0 bg-background-surface pr-2 text-center text-brand-meta font-medium text-text-muted',
    seat: 'flex shrink-0 items-center justify-center rounded-[0.3125rem] border font-medium tabular-nums leading-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background-surface motion-safe:transition-colors',
    selected: 'border-action-primary bg-action-primary text-action-primary-foreground',
    available:
      'bg-background-surface text-text-secondary hover:border-action-primary hover:bg-tint-primary hover:text-action-primary',
    stranded: 'border-dashed border-status-warning',
    edge: 'border-border-input',
    sold: 'cursor-not-allowed border-transparent bg-background-subtle',
    held: 'cursor-not-allowed border-dashed border-border-strong bg-background-canvas',
    unit: 'text-text-muted',
    unitChosen: 'text-action-primary',
  },
  stage: {
    zoom: 'flex h-11 w-11 items-center justify-center rounded-brand-control border border-brand-line-strong text-brand-ink-2 hover:border-brand-ink-3 hover:text-brand-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-focus disabled:cursor-not-allowed disabled:opacity-40',
    scroller:
      'overflow-auto overscroll-x-contain rounded-brand-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-focus',
    screen:
      'mx-auto h-1.5 w-[88%] rounded-t-[100%] bg-gradient-to-b from-brand-ink-3/70 to-transparent',
    screenLabel:
      'mt-1 flex items-center justify-center gap-1.5 text-brand-eyebrow uppercase text-brand-ink-3',
    sectionRule: 'mb-2.5 flex items-center gap-2 border-b border-brand-line pb-1.5',
    sectionName: 'text-brand-eyebrow uppercase text-brand-ink-2',
    sectionPrice: 'tabular-nums text-brand-ink',
    sectionTier: 'font-medium normal-case tracking-normal text-brand-ink-3',
    rowLabel:
      'sticky left-0 z-10 shrink-0 bg-brand-canvas pr-2 text-center text-brand-meta font-medium text-brand-ink-3',
    seat: 'flex shrink-0 items-center justify-center rounded-[0.3125rem] border font-medium tabular-nums leading-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-focus focus-visible:ring-offset-1 focus-visible:ring-offset-brand-canvas motion-safe:transition-colors',
    selected: 'border-brand-marigold bg-brand-marigold text-brand-on-marigold',
    available: 'bg-transparent text-brand-ink-2 hover:border-brand-marigold hover:text-brand-ink',
    stranded: 'border-dashed border-brand-caution',
    edge: 'border-brand-ink-3',
    sold: 'cursor-not-allowed border-transparent bg-brand-sunken',
    held: 'cursor-not-allowed border-dashed border-brand-line-strong bg-transparent',
    unit: 'text-brand-ink-3',
    unitChosen: 'text-brand-marigold',
  },
} as const;

export interface BuyerSeatMapProps {
  layout: SeatLayout;
  selected: ReadonlySet<string>;
  /** Seats the current selection leaves on their own — outlined as a gentle warning. */
  stranded: ReadonlySet<string>;
  onTap: (seatId: string, row: readonly SelectableSeat[]) => void;
  formatMinor: (minor: number) => string;
  seatStatusLabel: (status: string) => string;
  /** The words for an accessible seat kind, e.g. "Wheelchair space". */
  kindLabel: (kind: string) => string | null;
  labels?: BuyerSeatMapLabels;
  /** `stage` on the storefront's brand layer; `classic` (default) everywhere else. */
  appearance?: BuyerSeatMapAppearance;
  /** Quarter turns clockwise the plan starts turned by (the buyer's button changes it). */
  initialTurns?: number;
}

/**
 * The room, seat by seat.
 *
 * ── WHAT CHANGED FROM THE OLD GRID, AND WHY ────────────────────────────────────────
 * - Seats sit at their real positions. The old grid pushed every row to the left edge and
 *   capped an aisle at three seats wide, so a row that starts further along — or a wide aisle —
 *   drew somewhere it is not in the room.
 * - The map fits its container and zooms. It used to be a fixed size inside a card that the
 *   page itself scrolled sideways on a phone, 206 px past the screen edge.
 * - Each block is headed by its price ("₹150 · UPPER BALCONY"). The prices used to live only
 *   in a legend under the map, so a buyer had to look away from the seats to compare them.
 * - One seat is a tab stop and the arrow keys move between available seats. Tab used to walk
 *   through every seat in the room, one at a time, before reaching anything else.
 * - Row letters stay pinned to the left edge while the map scrolls sideways.
 *
 * Every seat is still a real button whose accessible name reads "Seat A12, …, ₹200, available",
 * and a sold seat is still a disabled button: the status is carried by the name and by shape
 * (no number, no outline), never by colour alone.
 */
export function BuyerSeatMap({
  layout,
  selected,
  stranded,
  onTap,
  formatMinor,
  seatStatusLabel,
  kindLabel,
  labels = BUYER_SEAT_MAP_LABELS_EN,
  appearance = 'classic',
  initialTurns = 0,
}: BuyerSeatMapProps) {
  const instructionsId = useId();
  const look = SEAT_MAP_LOOK[appearance];

  const categories = useMemo(() => new Map(layout.categories.map((c) => [c.id, c])), [layout]);
  const rows = useMemo(() => layout.sections.flatMap((section) => section.rows), [layout]);
  /*
    Turning the plan is the buyer's choice and lasts for the block in view: opening another block
    starts upright again. A quarter turn is drawn by placing every seat at its turned position (the
    seats stay upright buttons, so their numbers and every label stay readable and a tap still
    lands on the seat it shows).
  */
  const [turns, setTurns] = useState(initialTurns);
  const blockKey = layout.sections.map((section) => section.id).join('|');
  /*
    A new block starts unturned. Compared with the last key seen rather than skipping the first
    run, so React's development double-run of effects cannot drop `initialTurns`.
  */
  const lastBlockKey = useRef(blockKey);
  useEffect(() => {
    if (lastBlockKey.current === blockKey) return;
    lastBlockKey.current = blockKey;
    setTurns(0);
  }, [blockKey]);
  const [width, setWidth] = useState(0);
  /*
    Units to a line, at the smallest seat drawn: tables, boxes and booths that would run past the
    edge of the screen wrap onto the next line instead (the fourth box of a row used to sit off
    the right edge of a phone). Zooming in still scrolls, as for any room.
  */
  const baseSeat = Math.max(22, appearance === 'stage' ? BASE_SEAT : 0);
  const wrapUnits =
    width > 0
      ? Math.max(4.6, (width - 36 - 16) / (baseSeat + Math.max(3, Math.round(baseSeat * 0.22))))
      : undefined;
  const placed = useMemo(
    () =>
      layout.sections.map((section) =>
        usesGeometry(section, turns) ? placeBlock(section, turns, wrapUnits) : null,
      ),
    [layout, turns, wrapUnits],
  );
  // Whether a row's seats can be taken at all: a box with a seat gone is unavailable as a whole.
  const blockedRows = useMemo(() => {
    const blocked = new Set<Row>();
    for (const section of layout.sections) {
      if (!section.soldWhole) continue;
      for (const row of section.rows) {
        if (!wholeUnitOpen(row.seats)) blocked.add(row);
      }
    }
    return blocked;
  }, [layout]);
  const rowIndexOf = useMemo(() => new Map<Row, number>(rows.map((row, i) => [row, i])), [rows]);
  // Arrow keys move among seats that can be chosen; a sold seat is not somewhere to stop.
  const navRows = useMemo(
    () =>
      rows.map((row) => ({
        seats: blockedRows.has(row) ? [] : row.seats.filter((seat) => seat.status === 'AVAILABLE'),
      })),
    [rows, blockedRows],
  );
  const columns = useMemo(() => {
    // Only plain rows are laid out by column; a curved block or a table brings its own width.
    const all = layout.sections
      .filter((section) => !usesGeometry(section, turns))
      .flatMap((section) => section.rows.flatMap((row) => row.seats.map((seat) => seat.colIndex)));
    return all.length ? { min: Math.min(...all), max: Math.max(...all) } : { min: 1, max: 1 };
  }, [layout, turns]);

  /*
    The seat size fits the room into the space available, within a comfortable range: never so
    small a finger cannot hit one, never so large a small room looks like a toy. Past that range
    the map scrolls inside its own box — the page never scrolls sideways.
  */
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const [zoom, setZoom] = useState<number>(FIT_STEP);
  const span = Math.max(
    columns.max - columns.min + 1,
    ...placed.map((block) => (block ? block.geometry.width : 0)),
  );
  /*
    On the storefront's stage map no seat is drawn smaller than 24px, the WCAG 2.5.8 target
    size, whatever the zoom: on a phone the fitted size was 22px, which passed only through the
    spacing exception. A room wider than the screen then pans inside its own box, as it already
    does when zoomed in. The organizer's preview keeps its fit-to-box behaviour.
  */
  /*
    28px rather than 24 (2026-12-08): the seat number inside is 43% of the seat, so 28px is the
    smallest seat whose number reaches the 12px floor (docs/design/RESPONSIVE-FOUNDATION.md,
    phase 5). At 24px it was 9px, which nobody could read on a phone.
  */
  const minSeat = appearance === 'stage' ? 28 : 0;
  const fitted = width > 0 ? clamp((width - 48) / (span * 1.24), Math.max(22, minSeat), 32) : 28;
  const size = Math.max(minSeat, Math.round(fitted * ZOOM_STEPS[zoom]));
  // Zooming out further would not change anything once the floor is reached.
  const atSmallest = zoom === 0 || size <= minSeat;
  const gap = Math.max(3, Math.round(size * 0.22));
  const step = size + gap;
  const gutter = Math.max(28, Math.round(size * 1.15));
  /*
    The seat number: 43% of the seat, never under 12px. A seat too small for that (the
    organizer's fitted preview of a big room) shows no number, like a printed plan; its name is
    still on the button for assistive technology and in the tooltip, and zooming in brings the
    numbers back.
  */
  const numberPx = Math.round(size * 0.43);
  const showNumbers = numberPx >= 12;

  const seatRefs = useRef(new Map<string, HTMLButtonElement>());
  const [active, setActive] = useState<string | null>(null);
  const tabStop = useMemo(() => {
    const available = navRows.flatMap((row) => row.seats.map((seat) => seat.id));
    return active && available.includes(active) ? active : (available[0] ?? null);
  }, [active, navRows]);

  /** One seat as a button. Plain rows and the shaped blocks draw the very same one. */
  const renderSeat = (
    seat: Row['seats'][number],
    row: Row,
    rowIndex: number,
    selectable: SelectableSeat[],
    section: Section,
    style: CSSProperties,
  ) => {
    const category = categories.get(seat.categoryId);
    // A box or table with a seat gone cannot be had whole, so none of its seats can be chosen.
    const blocked = blockedRows.has(row);
    const available = seat.status === 'AVAILABLE' && !blocked;
    const isSelected = selected.has(seat.id);
    const kind = kindLabel(seat.kind);
    const priceLabel = category ? formatMinor(category.priceMinor) : null;
    const unit = section.soldWhole
      ? wholeUnitName(section.arrangement, row.label, labels.unitWords)
      : null;
    // "Box 2 seat 3" for the third seat of a box; "A12" for a seat in a row of letters.
    const name =
      section.arrangement && section.arrangement !== 'ROWS'
        ? `${wholeUnitName(section.arrangement, row.label, labels.unitWords)} seat ${seat.label}`
        : `${row.label}${seat.label}`;
    const together = unit
      ? (labels.soldTogether ?? BUYER_SEAT_MAP_LABELS_EN.soldTogether!)(
          unit,
          row.seats.filter((other) => other.kind !== 'GAP').length,
        )
      : null;

    const state = isSelected
      ? look.selected
      : available
        ? `${look.available} ${stranded.has(seat.id) ? look.stranded : look.edge}`
        : seat.status === 'SOLD'
          ? look.sold
          : look.held;

    return (
      <button
        key={seat.id}
        ref={(element) => {
          if (element) seatRefs.current.set(seat.id, element);
          else seatRefs.current.delete(seat.id);
        }}
        type="button"
        disabled={!available}
        aria-pressed={isSelected}
        /*
          The ROW is part of the seat's name: "Seat 1" alone was the first
          seat of every row, identical to a screen reader.
        */
        aria-label={[
          labels.seatName(name),
          together,
          kind,
          priceLabel,
          seatStatusLabel(seat.status === 'AVAILABLE' && blocked ? 'UNAVAILABLE' : seat.status),
        ]
          .filter(Boolean)
          .join(', ')}
        title={[together ?? name, category?.name, priceLabel, kind].filter(Boolean).join(' - ')}
        tabIndex={seat.id === tabStop ? 0 : -1}
        onFocus={() => setActive(seat.id)}
        onClick={() => onTap(seat.id, selectable)}
        onKeyDown={(event) => {
          const arrow = ARROWS[event.key];
          if (!arrow) return;
          const direction = arrowOnTurnedPlan(arrow, turns);
          event.preventDefault();
          const next = seatInDirection(navRows, { rowIndex, seatId: seat.id }, direction);
          if (!next) return;
          setActive(next.seatId);
          seatRefs.current.get(next.seatId)?.focus();
        }}
        style={{ width: size, height: size, fontSize: numberPx, ...style }}
        className={`${look.seat} ${state}`}
      >
        {/*
          Only a seat that can be had shows its number. A sold seat is a
          plain filled tile — the absence is the signal, as it is on a
          printed plan — and an accessible seat shows its mark instead.
        */}
        {available ? (
          isAccessible(seat.kind) ? (
            <Accessibility aria-hidden style={{ width: size * 0.55, height: size * 0.55 }} />
          ) : showNumbers ? (
            seatNumber(seat.label)
          ) : null
        ) : null}
      </button>
    );
  };

  const toSelectable = (seats: Row['seats'], section: Section): SelectableSeat[] =>
    seats.map((seat) => ({
      id: seat.id,
      colIndex: seat.colIndex,
      categoryId: seat.categoryId,
      status: seat.status,
      kind: seat.kind,
      soldWhole: section.soldWhole || undefined,
    }));

  const quarter = ((turns % 4) + 4) % 4;
  const focal = layout.focal?.kind;
  const focalLabel =
    focal === 'FIELD'
      ? labels.fieldThisWay
      : focal && focal !== 'SCREEN'
        ? labels.stageThisWay
        : labels.screenThisWay;

  return (
    <div className="min-w-0 space-y-2">
      <div className="flex items-center justify-end gap-1">
        <button
          type="button"
          aria-label={labels.rotate ?? BUYER_SEAT_MAP_LABELS_EN.rotate}
          title={labels.rotate ?? BUYER_SEAT_MAP_LABELS_EN.rotate}
          data-testid="seat-map-rotate"
          data-turns={turns}
          onClick={() => setTurns((t) => (t + 1) % 4)}
          className={look.zoom}
        >
          <RotateCw className="h-4 w-4" aria-hidden />
        </button>
        {(
          [
            { label: labels.zoomOut, icon: Minus, disabled: atSmallest, next: zoom - 1 },
            {
              label: labels.zoomReset,
              icon: ScanLine,
              disabled: zoom === FIT_STEP,
              next: FIT_STEP,
            },
            {
              label: labels.zoomIn,
              icon: Plus,
              disabled: zoom === ZOOM_STEPS.length - 1,
              next: zoom + 1,
            },
          ] as const
        ).map(({ label, icon: Icon, disabled, next }) => (
          <button
            key={label}
            type="button"
            aria-label={label}
            title={label}
            disabled={disabled}
            onClick={() => setZoom(next)}
            className={look.zoom}
          >
            <Icon className="h-4 w-4" aria-hidden />
          </button>
        ))}
      </div>

      <div
        ref={scroller}
        data-testid="seat-map-scroll"
        role="group"
        aria-label={labels.mapLabel}
        aria-describedby={instructionsId}
        // A scrollable box must be reachable by keyboard; with no seat to stop on, the box is.
        tabIndex={tabStop ? undefined : 0}
        className={look.scroller}
      >
        <p id={instructionsId} className="sr-only">
          {labels.mapInstructions}
        </p>
        <div className="mx-auto w-max pb-3 pr-2">
          {/* The screen — or stage — spans the seats, not the row letters beside them. */}
          {/*
            Turned, the stage is no longer above the seats: the bar goes and an arrow points
            to the side the stage is now on (a quarter turn clockwise puts it on the right).
          */}
          <div style={{ paddingLeft: gutter }} data-stage-side={STAGE_SIDE[quarter]}>
            {quarter === 0 ? <div className={look.screen} /> : null}
            <p className={look.screenLabel}>
              {quarter === 1 ? (
                <ArrowRight className="h-3.5 w-3.5" aria-hidden />
              ) : quarter === 2 ? (
                <ArrowDown className="h-3.5 w-3.5" aria-hidden />
              ) : quarter === 3 ? (
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
              ) : (
                <MonitorPlay className="h-3.5 w-3.5" aria-hidden />
              )}
              {focalLabel}
            </p>
          </div>

          <div className="mt-6 space-y-7">
            {layout.sections.map((section, sectionIndex) => {
              const sectionCategories = [
                ...new Set(section.rows.flatMap((row) => row.seats.map((seat) => seat.categoryId))),
              ]
                .map((id) => categories.get(id))
                .filter((category): category is NonNullable<typeof category> => Boolean(category));
              const price =
                sectionCategories.length === 1
                  ? formatMinor(sectionCategories[0].priceMinor)
                  : sectionCategories.length > 1
                    ? labels.priceFrom(
                        formatMinor(Math.min(...sectionCategories.map((c) => c.priceMinor))),
                      )
                    : null;
              const swatch = sectionCategories.length === 1 ? sectionCategories[0].colorHex : null;
              /*
                The price category's own name, when it is not the block's: "₹10 · BALCONY ·
                Premium". It is what the basket, Review & pay and the ticket call these seats, so
                the map says it too rather than letting "Premium" appear from nowhere later.
              */
              const tier =
                sectionCategories.length === 1
                  ? seatGroupName([section.name], sectionCategories[0].name).category
                  : null;

              return (
                <div key={`${sectionIndex}-${section.name}`}>
                  <div className={look.sectionRule} style={{ marginLeft: gutter }}>
                    {swatch ? (
                      <span
                        aria-hidden
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: swatch }}
                      />
                    ) : null}
                    <p className={look.sectionName}>
                      {price ? (
                        <>
                          <span className={look.sectionPrice}>{price}</span>
                          <span aria-hidden> - </span>
                        </>
                      ) : null}
                      {section.name}
                      {tier ? <span className={look.sectionTier}> - {tier}</span> : null}
                    </p>
                  </div>

                  {(() => {
                    const shaped = placed[sectionIndex];
                    if (shaped) {
                      return (
                        <ShapedBlock
                          section={section}
                          block={shaped}
                          step={step}
                          size={size}
                          gutter={gutter}
                          look={look}
                          labels={labels}
                          fontPx={Math.max(12, numberPx)}
                          selected={selected}
                          renderSeat={(seat, rowIndex, style) => {
                            const row = section.rows[rowIndex];
                            const sorted = [...row.seats].sort((a, b) => a.colIndex - b.colIndex);
                            return renderSeat(
                              seat,
                              row,
                              rowIndexOf.get(row) ?? 0,
                              toSelectable(sorted, section),
                              section,
                              style,
                            );
                          }}
                        />
                      );
                    }
                    return (
                      <div className="flex flex-col" style={{ rowGap: gap }}>
                        {section.rows.map((row) => {
                          const sorted = [...row.seats].sort((a, b) => a.colIndex - b.colIndex);
                          const rowIndex = rowIndexOf.get(row) ?? 0;
                          const selectable = toSelectable(sorted, section);
                          // A staggered row sits half a seat (or more) along.
                          const shift = ((row.offsetHalf ?? 0) * step) / 2;
                          return (
                            <div key={`${sectionIndex}-${row.label}`} className="flex items-center">
                              <span className={look.rowLabel} style={{ width: gutter }}>
                                {row.label}
                              </span>
                              <div
                                className="flex"
                                style={shift ? { paddingLeft: shift } : undefined}
                              >
                                {sorted.map((seat, index) => {
                                  const previous =
                                    index === 0 ? columns.min - 1 : sorted[index - 1].colIndex;
                                  // Where the seat really is: after a leading offset or an aisle.
                                  const offset =
                                    (seat.colIndex - previous - 1) * step + (index === 0 ? 0 : gap);
                                  return renderSeat(seat, row, rowIndex, selectable, section, {
                                    marginLeft: offset,
                                  });
                                })}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })()}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The number written on a seat: its label without the row letters. */
const seatNumber = (label: string) => label.replace(/^[A-Za-z]+/, '');

/**
 * A block drawn from the shared geometry: curved rows, or tables, boxes and booths.
 *
 * The seats are the same buttons as everywhere (`renderSeat`), placed at their positions. Under
 * them an SVG draws what is not a seat: a table's circle, a box's outline, and the unit's name
 * ("Table 3", "Box 2", from the row label) or, in a curved block, each row's letter. The SVG
 * takes no pointer events, so it can never get between a finger and a seat.
 */
function ShapedBlock({
  section,
  block,
  step,
  size,
  gutter,
  look,
  labels,
  fontPx,
  selected,
  renderSeat,
}: {
  section: Section;
  block: PlacedBlock;
  step: number;
  size: number;
  gutter: number;
  look: (typeof SEAT_MAP_LOOK)[BuyerSeatMapAppearance];
  labels: BuyerSeatMapLabels;
  fontPx: number;
  selected: ReadonlySet<string>;
  renderSeat: (seat: Row['seats'][number], rowIndex: number, style: CSSProperties) => ReactNode;
}) {
  const { geometry, at, rowStart, turns } = block;
  const arrangement = section.arrangement ?? 'ROWS';
  const width = geometry.width * step;
  const height = geometry.height * step;
  const unitFor = (rowIndex: number) =>
    wholeUnitName(arrangement, section.rows[rowIndex].label, labels.unitWords);
  const chosen = (rowIndex: number) => {
    const seats = section.rows[rowIndex].seats;
    return seats.length > 0 && seats.every((seat) => selected.has(seat.id));
  };

  return (
    <div
      data-testid="shaped-block"
      data-arrangement={arrangement}
      data-turns={turns}
      className="relative"
      // A turned row's letter stands above, below or after the row: room is kept for it.
      style={{
        marginLeft: gutter,
        width,
        height,
        marginTop: turns === 1 ? size : undefined,
        marginBottom: turns === 3 ? size : undefined,
        marginRight: turns === 2 ? size * 1.5 : undefined,
      }}
    >
      <svg
        aria-hidden
        width={width}
        height={height}
        className="pointer-events-none absolute left-0 top-0 overflow-visible"
      >
        {geometry.units.map((unit) => {
          const on = chosen(unit.row);
          const name = unitFor(unit.row);
          const cls = on ? look.unitChosen : look.unit;
          const cx = unit.cx * step;
          const cy = unit.cy * step;
          if (unit.kind === 'TABLE') {
            const r = unit.r * step;
            // "Table 3" when it fits inside the circle, otherwise just its number.
            const fits = r * 2 - 8 >= name.length * fontPx * 0.6;
            return (
              <g key={unit.row} className={cls} data-unit={name}>
                <circle
                  cx={cx}
                  cy={cy}
                  r={r}
                  fill="currentColor"
                  fillOpacity={on ? 0.16 : 0.06}
                  stroke="currentColor"
                  strokeOpacity={on ? 1 : 0.5}
                  strokeWidth={on ? 2.5 : 1.5}
                />
                <text
                  x={cx}
                  y={cy}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fill="currentColor"
                  fontSize={fontPx}
                  fontWeight={600}
                >
                  {fits ? name : name.split(/\s+/).slice(-1)[0]}
                </text>
              </g>
            );
          }
          const w = unit.hw * 2 * step;
          const h = unit.hh * 2 * step;
          return (
            <g key={unit.row} className={cls} data-unit={name}>
              <rect
                x={cx - w / 2}
                y={cy - h / 2}
                width={w}
                height={h}
                rx={Math.round(size * 0.3)}
                fill="currentColor"
                fillOpacity={on ? 0.16 : 0.06}
                stroke="currentColor"
                strokeOpacity={on ? 1 : 0.5}
                strokeWidth={on ? 2.5 : 1.5}
              />
              {/* In the gap above the box, where nothing else is drawn. */}
              <text
                x={cx - w / 2 + 2}
                y={cy - h / 2 - 5}
                fill="currentColor"
                fontSize={fontPx}
                fontWeight={600}
              >
                {name}
              </text>
            </g>
          );
        })}
        {/* A curved or staggered row has no box round it; its letter stands before its first seat. */}
        {arrangement === 'ROWS'
          ? section.rows.map((row, rowIndex) => {
              const start = rowStart.get(rowIndex);
              if (!start) return null;
              // The row's letter stands before its first seat, whichever way the row now runs.
              const before = [
                { dx: -0.75, dy: 0, anchor: 'end' },
                { dx: 0, dy: -0.95, anchor: 'middle' },
                { dx: 0.75, dy: 0, anchor: 'start' },
                { dx: 0, dy: 0.95, anchor: 'middle' },
              ][turns] as { dx: number; dy: number; anchor: 'start' | 'middle' | 'end' };
              return (
                <text
                  key={row.label}
                  x={start.x * step + before.dx * size}
                  y={start.y * step + before.dy * size}
                  textAnchor={before.anchor}
                  dominantBaseline="central"
                  className={look.unit}
                  fill="currentColor"
                  fontSize={fontPx}
                  fontWeight={500}
                >
                  {row.label}
                </text>
              );
            })
          : null}
      </svg>
      {section.rows.flatMap((row, rowIndex) =>
        [...row.seats]
          .sort((a, b) => a.colIndex - b.colIndex)
          .map((seat) => {
            const place = at.get(seat.id);
            if (!place) return null;
            return renderSeat(seat, rowIndex, {
              position: 'absolute',
              left: place.x * step - size / 2,
              top: place.y * step - size / 2,
            });
          }),
      )}
    </div>
  );
}
