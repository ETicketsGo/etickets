import {
  seatSelectionDisplayTotal,
  type SeatLayoutPriceInput,
} from '@/features/pricing/price-display';
import type {
  Seat,
  SeatCategory,
  SeatMap,
  SeatRow,
  SeatSection,
  VenueSectionSummary,
} from './schema';

/**
 * How seats are chosen on any seated show: a cinema, a theatre, an arena.
 *
 * The website's rules (web-kit `seat-selection.ts` and the show page), ported as pure functions
 * because the app cannot import the web kit. They decide only what the app OFFERS; the server
 * holds the seats when the booking is created and refuses anything that is no longer free.
 */

/** The most seats one booking may take (web-kit MAX_SEATS_PER_BOOKING). */
export const MAX_SEATS_PER_BOOKING = 10;

/** A place in a row that is not a seat. */
export function isGap(seat: Pick<Seat, 'kind'>): boolean {
  return seat.kind === 'GAP';
}

/**
 * The seats that make up a unit sold whole (a box, a table): every seat of the row except gaps
 * and seats kept off sale. A unit with any SOLD seat is not on sale at all. The server's rule
 * (apps/api/src/inventory/whole-rows.ts), as the website applies it.
 */
export function wholeUnitSeats<T extends Pick<Seat, 'kind' | 'status'>>(row: readonly T[]): T[] {
  if (row.some((seat) => !isGap(seat) && seat.status === 'SOLD')) return [];
  return row.filter((seat) => !isGap(seat) && seat.status !== 'BLOCKED');
}

/** Whether a box or table can be taken whole: it has seats, and every one is open. */
export function wholeUnitOpen(row: readonly Pick<Seat, 'kind' | 'status'>[]): boolean {
  const seats = wholeUnitSeats(row);
  return seats.length > 0 && seats.every((seat) => seat.status === 'AVAILABLE');
}

export interface SeatTapResult {
  selected: string[];
  /** The tap asked for more seats than one booking may take, and nothing changed. */
  limitReached: boolean;
}

/**
 * The selection after a tap on `seatId`, which sits in `row` (web-kit `applySeatTap`, picking
 * seat by seat). A tap on a chosen seat releases it. A seat of a unit sold whole brings the whole
 * unit in, or takes it out. Nothing past `max` is added.
 */
export function applySeatTap(args: {
  selected: readonly string[];
  row: readonly Seat[];
  seatId: string;
  soldWhole?: boolean | null;
  max?: number;
}): SeatTapResult {
  const { selected, row, seatId } = args;
  const max = args.max ?? MAX_SEATS_PER_BOOKING;
  const unchanged = { selected: [...selected], limitReached: false };
  const seat = row.find((candidate) => candidate.id === seatId);
  if (!seat || isGap(seat)) return unchanged;

  if (args.soldWhole) {
    const rowIds = new Set(row.map((s) => s.id));
    if (selected.some((id) => rowIds.has(id))) {
      return { selected: selected.filter((id) => !rowIds.has(id)), limitReached: false };
    }
    if (!wholeUnitOpen(row)) return unchanged;
    const unit = wholeUnitSeats(row).map((s) => s.id);
    if (selected.length + unit.length > max) return { selected: [...selected], limitReached: true };
    return { selected: [...selected, ...unit], limitReached: false };
  }

  if (selected.includes(seatId)) {
    return { selected: selected.filter((id) => id !== seatId), limitReached: false };
  }
  if (seat.status !== 'AVAILABLE') return unchanged;
  if (selected.length >= max) return { selected: [...selected], limitReached: true };
  return { selected: [...selected, seatId], limitReached: false };
}

/** "Box 2", "Table 3": a unit's name from its row label and its block's arrangement. */
export function wholeUnitName(arrangement: string | null | undefined, rowLabel: string): string {
  const word =
    arrangement === 'TABLES'
      ? 'Table'
      : arrangement === 'BOXES'
        ? 'Box'
        : arrangement === 'BOOTHS'
          ? 'Booth'
          : '';
  const label = rowLabel.trim();
  if (!word || label.toLowerCase().startsWith(word.toLowerCase())) return label;
  return `${word} ${label}`;
}

/* ---------- what the buyer has seen, across the blocks of a large venue ---------- */

export interface KnownSeat {
  label: string;
  rowLabel: string;
  categoryId: string;
  sectionName: string;
  /** The block it was seen in, to read it again before booking. Null on a cinema. */
  sectionId: string | null;
  /** "Box 2" when the seat belongs to a unit sold whole; null for an ordinary seat. */
  unit: string | null;
}

/**
 * Every seat the buyer has SEEN, not just the block on screen (the website's `known` map).
 *
 * A large venue is read one block at a time; a buyer who takes two seats in the stalls and then
 * opens the balcony keeps the stalls seats. The basket, the price and the booking all read this.
 */
export function rememberSeats(
  prev: ReadonlyMap<string, KnownSeat>,
  map: SeatMap,
  sectionId: string | null,
): Map<string, KnownSeat> {
  const next = new Map(prev);
  for (const section of map.sections) {
    for (const row of section.rows) {
      for (const seat of row.seats) {
        if (isGap(seat)) continue;
        next.set(seat.id, {
          label: seat.label,
          rowLabel: row.label,
          categoryId: seat.categoryId,
          sectionName: section.name,
          sectionId: section.id ?? sectionId,
          unit: section.soldWhole ? wholeUnitName(section.arrangement, row.label) : null,
        });
      }
    }
  }
  return next;
}

/**
 * The booking lines for a selection, exactly as the website sends them: one line per seat
 * CATEGORY, in the order the categories were first chosen, each `{ ticketTypeId, quantity,
 * seatIds }` with the seats in the order they were chosen. A seat whose category has no ticket
 * type cannot be sold and is left out.
 */
export function bookingItemsFromSelection(
  selected: readonly string[],
  known: ReadonlyMap<string, KnownSeat>,
  categories: readonly Pick<SeatCategory, 'id' | 'ticketTypeId'>[],
): { ticketTypeId: string; quantity: number; seatIds: string[] }[] {
  const ticketTypeByCategory = new Map(categories.map((c) => [c.id, c.ticketTypeId]));
  const byCategory = new Map<string, string[]>();
  for (const id of selected) {
    const seat = known.get(id);
    if (!seat) continue;
    byCategory.set(seat.categoryId, [...(byCategory.get(seat.categoryId) ?? []), id]);
  }
  const items: { ticketTypeId: string; quantity: number; seatIds: string[] }[] = [];
  for (const [categoryId, seatIds] of byCategory) {
    const ticketTypeId = ticketTypeByCategory.get(categoryId);
    if (!ticketTypeId) continue;
    items.push({ ticketTypeId, quantity: seatIds.length, seatIds });
  }
  return items;
}

/** The face price of each chosen seat, from the categories' prices. */
function facePrices(
  selected: readonly string[],
  known: ReadonlyMap<string, KnownSeat>,
  categories: readonly Pick<SeatCategory, 'id' | 'priceMinor'>[],
): number[] {
  const price = new Map(categories.map((c) => [c.id, c.priceMinor]));
  return selected.map((id) => {
    const seat = known.get(id);
    return seat ? (price.get(seat.categoryId) ?? 0) : 0;
  });
}

/**
 * The total to SHOW for the chosen seats before the checkout's quote: in an all-in market (the
 * US) the sum of the all-in prices, or null (no number) when any is missing, so the figure is
 * never lower than the charge; elsewhere the face total.
 */
export function selectionDisplayTotal(
  selected: readonly string[],
  known: ReadonlyMap<string, KnownSeat>,
  categories: readonly Pick<SeatCategory, 'id' | 'priceMinor'>[],
  layout: SeatLayoutPriceInput | null | undefined,
): number | null {
  return seatSelectionDisplayTotal(facePrices(selected, known, categories), layout);
}

/**
 * The chosen seats in words, sorted as a person reads them: "A11, A12", and a unit sold whole
 * once, as the website's basket: "Box 2, 4 seats, sold together".
 */
export function selectionNames(
  selected: readonly string[],
  known: ReadonlyMap<string, KnownSeat>,
): string[] {
  const units = new Map<string, number>();
  const seats: string[] = [];
  for (const id of selected) {
    const seat = known.get(id);
    if (!seat) continue;
    if (seat.unit) units.set(seat.unit, (units.get(seat.unit) ?? 0) + 1);
    else seats.push(`${seat.rowLabel}${seat.label}`);
  }
  seats.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const unitNames = [...units.entries()].map(
    ([unit, n]) => `${unit}, ${n} ${n === 1 ? 'seat' : 'seats'}, sold together`,
  );
  return [...unitNames, ...seats];
}

/** The blocks the chosen seats are in, to read each again before booking. */
export function sectionsOfSelection(
  selected: readonly string[],
  known: ReadonlyMap<string, KnownSeat>,
): (string | null)[] {
  const ids = new Set<string | null>();
  for (const id of selected) {
    const seat = known.get(id);
    if (seat) ids.add(seat.sectionId);
  }
  return [...ids];
}

/** Whether a seat of this row can be picked, including the rule for a unit sold whole. */
export function seatPickable(
  seat: Seat,
  row: SeatRow,
  soldWhole: boolean | null | undefined,
  category: SeatCategory | undefined,
): boolean {
  if (isGap(seat) || seat.status !== 'AVAILABLE' || !category?.ticketTypeId) return false;
  return soldWhole ? wholeUnitOpen(row.seats) : true;
}

/* ---------- the venue overview: choose your area ---------- */

/** Whether a block can be opened to pick seats: it has seats left and is not a standing zone. */
export function sectionPickable(section: VenueSectionSummary): boolean {
  if (section.kind === 'ZONE') return false;
  if (section.state === 'SOLD_OUT' || section.state === 'CLOSED') return false;
  return (section.availableCount ?? 1) > 0;
}

/**
 * A block described as the website's venue list describes it:
 * "Balcony, 42 of 60 seats available, from Rs 500", "Pit, 80 of 100 places available",
 * "Stalls, sold out". `price` is already formatted, or null when there is no figure to show.
 */
export function describeSection(section: VenueSectionSummary, price: string | null): string {
  const soldOut =
    section.state === 'SOLD_OUT' || section.state === 'CLOSED' || section.availableCount === 0;
  if (soldOut) return `${section.name}, sold out`;
  if (section.availableCount == null || section.totalCount == null) {
    return price ? `${section.name}, from ${price}` : section.name;
  }
  const unit = section.kind === 'ZONE' ? 'places' : 'seats';
  const base = `${section.name}, ${section.availableCount} of ${section.totalCount} ${unit} available`;
  return price ? `${base}, from ${price}` : base;
}

/** A seat's name where it is shown on its own: "A12", or "Box 2, seat 3" in a unit sold whole. */
export function seatDisplayName(
  section: Pick<SeatSection, 'soldWhole' | 'arrangement'>,
  row: Pick<SeatRow, 'label'>,
  seat: Pick<Seat, 'label'>,
): string {
  if (section.soldWhole)
    return `${wholeUnitName(section.arrangement, row.label)}, seat ${seat.label}`;
  return `${row.label}${seat.label}`;
}
