import { z } from 'zod';
import { t } from '@/i18n';

/**
 * Runtime contract for GET /public/shows/:sessionId/seats.
 *
 * Verified against the QA API on 2026-08-04 (session cmsdp3od100758jznrl6atlru), and
 * cross-checked against the projection in apps/api/src/shows/shows.service.ts so the
 * optional/nullable marks below match what the server can actually emit rather than
 * what one sample happened to contain.
 */

/**
 * Seat state, and the app treats the server as the only source of it.
 *
 * The API stores this as a free string (ShowSeat.status) with three values in practice.
 * It is parsed as an open string rather than a z.enum on purpose: an unrecognised state
 * from a newer API must render as unselectable, not throw away the whole seat map and
 * leave the user unable to book anything.
 */
export const SEAT_STATUSES = ['AVAILABLE', 'HELD', 'SOLD'] as const;
export type KnownSeatStatus = (typeof SEAT_STATUSES)[number];

export const seatSchema = z.object({
  id: z.string(),
  /** Seat number within the row ("12"). Combined with the row label for "A12". */
  label: z.string(),
  /** Position within the row. Used for layout so holes in the sequence stay holes. */
  colIndex: z.number().int(),
  categoryId: z.string(),
  status: z.string(),
  /**
   * SEAT, GAP, WHEELCHAIR or COMPANION. A GAP holds a place in the row and is not a seat.
   * Optional: an older API did not send it.
   */
  kind: z.string().nullish(),
});

export const seatRowSchema = z.object({
  label: z.string(),
  seats: z.array(seatSchema),
});

export const seatSectionSchema = z.object({
  /** The block's id on a sectioned venue; what `?section=` asks for. */
  id: z.string().nullish(),
  name: z.string(),
  /** ROWS, TABLES, BOXES or BOOTHS. Absent means ROWS. */
  arrangement: z.string().nullish(),
  /** Each row (a box, a table) is sold as a whole: all its seats or none. */
  soldWhole: z.boolean().nullish(),
  rows: z.array(seatRowSchema),
});

export const seatCategorySchema = z.object({
  id: z.string(),
  /**
   * NULLABLE, and it matters: the server returns null when no ticket type is mapped to
   * this seat category for this session. Seats in such a category have no price and
   * cannot be added to a booking, because a booking line is keyed by ticketTypeId.
   */
  ticketTypeId: z.string().nullable(),
  name: z.string(),
  colorHex: z.string().nullable(),
  priceMinor: z.number().int(),
});

/**
 * All-in price display (#785): in an all-in market (the US) the map's prices are shown from this
 * table, keyed by the face priceMinor as a string. Optional: an older API did not send either.
 */
const seatLayoutPriceFields = {
  priceDisplayMode: z.string().nullish(),
  allInPriceMinorByPrice: z.record(z.string(), z.number()).nullish(),
};

/** Seats to pick from: a whole cinema, or one block of a large venue. */
export const seatMapSchema = z.object({
  view: z.literal('seats'),
  sessionId: z.string(),
  categories: z.array(seatCategorySchema),
  sections: z.array(seatSectionSchema),
  ...seatLayoutPriceFields,
  /**
   * What the audience faces: a cinema SCREEN, a stage (STAGE_END, STAGE_THRUST, ...), a
   * FIELD. Optional and a plain string, so an older API or a new kind cannot fail the
   * parse; `focalLabel` decides what to show.
   */
  focal: z.object({ kind: z.string() }).nullish(),
});

/**
 * The word over the seat map, with the website's rule: a field says Field, any other
 * known focal point that is not a cinema screen is a stage, and no focal point at all
 * keeps the cinema default.
 */
export function focalLabel(focal: { kind: string } | null | undefined): string {
  if (!focal || focal.kind === 'SCREEN') return t('mobileEvents.seat.focal.screen');
  if (focal.kind === 'FIELD') return t('mobileEvents.seat.focal.field');
  return t('mobileEvents.seat.focal.stage');
}

/**
 * One block on a large venue's overview. No rows — that is the point of the overview.
 *
 * Only what identifies the block is required; the counts and prices the app lists blocks with
 * are optional, so an older API, or a block without them, cannot fail the parse. The outline
 * (shape) is not read: the app lists the blocks, as the website does on a phone.
 */
export const venueSectionSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  /** SECTION, or ZONE: a standing zone, shown for context and bought by quantity. */
  kind: z.string().nullish(),
  availableCount: z.number().int().nullish(),
  totalCount: z.number().int().nullish(),
  /** ON_SALE, SOLD_OUT or CLOSED. */
  state: z.string().nullish(),
  priceMinorFrom: z.number().int().nullish(),
  priceMinorTo: z.number().int().nullish(),
  colorHex: z.string().nullish(),
  categoryName: z.string().nullish(),
});

/**
 * The map of a sectioned venue (theatre, arena, stadium) with no seats in it.
 *
 * The API sends this for a SECTIONED layout when no block was asked for, and the seats of one
 * block only on a second request. Parsing it with the seats schema required `rows` and threw
 * ApiContractError — telling the buyer to update an app that was already current.
 */
export const venueOverviewSchema = z.object({
  view: z.literal('overview'),
  sessionId: z.string(),
  categories: z.array(seatCategorySchema),
  sections: z.array(venueSectionSummarySchema),
  ...seatLayoutPriceFields,
  focal: z.object({ kind: z.string() }).nullish(),
});

/**
 * Either shape, discriminated by `view`, exactly as GET /public/shows/:sessionId/seats sends
 * it. A union rather than optional rows, so nothing can reach for seats on an overview.
 */
export const seatMapResponseSchema = z.discriminatedUnion('view', [
  seatMapSchema,
  venueOverviewSchema,
]);

export type Seat = z.infer<typeof seatSchema>;
export type SeatRow = z.infer<typeof seatRowSchema>;
export type SeatSection = z.infer<typeof seatSectionSchema>;
export type SeatCategory = z.infer<typeof seatCategorySchema>;
export type SeatMap = z.infer<typeof seatMapSchema>;
export type VenueOverview = z.infer<typeof venueOverviewSchema>;
export type VenueSectionSummary = z.infer<typeof venueSectionSummarySchema>;
export type SeatMapResponse = z.infer<typeof seatMapResponseSchema>;

/**
 * Whether a seat can be picked, from the SERVER's status alone.
 *
 * Deliberately not "status !== 'SOLD'": anything the app does not recognise is treated
 * as unavailable. Erring toward unselectable costs a user one seat; erring the other
 * way sends a booking for a seat someone else is sitting in.
 */
export function isSelectable(seat: Seat, category: SeatCategory | undefined): boolean {
  return seat.status === 'AVAILABLE' && Boolean(category?.ticketTypeId);
}

/** Human-facing state for a seat, including the app's own selection overlay. */
export type SeatVisualState = 'available' | 'selected' | 'held' | 'sold' | 'unavailable';

export function seatVisualState(
  seat: Seat,
  category: SeatCategory | undefined,
  selected: boolean,
): SeatVisualState {
  // Selection is a local overlay on an AVAILABLE seat and never masks a server state:
  // if the server says SOLD, that wins even if this device thinks it is selected.
  if (seat.status === 'SOLD') return 'sold';
  if (seat.status === 'HELD') return 'held';
  if (!category?.ticketTypeId) return 'unavailable';
  if (seat.status !== 'AVAILABLE') return 'unavailable';
  return selected ? 'selected' : 'available';
}

/** "A12" — the label a user reads out at the door. */
export function seatName(rowLabel: string, seat: Seat): string {
  return `${rowLabel}${seat.label}`;
}
