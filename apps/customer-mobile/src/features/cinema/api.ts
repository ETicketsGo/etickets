import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { getParsed } from '@/services/http';
import { seatSelectionDisplayTotal } from '@/features/pricing/price-display';
import { seatMapResponseSchema, type Seat, type SeatMap, type SeatMapResponse } from './schema';
import { bookingItemsFromSelection, rememberSeats } from './selection';

export const cinemaKeys = {
  all: ['cinema'] as const,
  seats: (sessionId: string, sectionId: string | null = null) =>
    [...cinemaKeys.all, 'seats', sessionId, sectionId ?? ''] as const,
};

/**
 * GET /public/shows/:sessionId/seats, optionally for one block (`?section=`), as the website
 * reads it. A cinema or a small room answers with its seats; a SECTIONED venue answers with an
 * overview of blocks when no block is named, and with that block's seats when one is.
 */
export function fetchSeatLayout(
  sessionId: string,
  sectionId: string | null,
): Promise<SeatMapResponse> {
  return getParsed(
    `/public/shows/${encodeURIComponent(sessionId)}/seats`,
    seatMapResponseSchema,
    sectionId ? { section: sectionId } : undefined,
  );
}

/**
 * The seat layout for a session: the venue overview, or the seats of the block chosen.
 *
 * `staleTime: 0` and a refetch on focus, because this is live inventory shared with every
 * other person looking at the same show. While the next block loads, the previous answer stays
 * on screen (as on the website) rather than blanking the map.
 */
export function useSeatLayout(sessionId: string, sectionId: string | null, enabled = true) {
  return useQuery<SeatMapResponse>({
    queryKey: cinemaKeys.seats(sessionId, sectionId),
    queryFn: () => fetchSeatLayout(sessionId, sectionId),
    enabled: enabled && Boolean(sessionId),
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    placeholderData: keepPreviousData,
  });
}

/** Every seat in the map, flattened, each carrying its row label. */
export function flattenSeats(
  map: SeatMap,
): { rowLabel: string; sectionName: string; seat: Seat }[] {
  return map.sections.flatMap((section) =>
    section.rows.flatMap((row) =>
      row.seats.map((seat) => ({ rowLabel: row.label, sectionName: section.name, seat })),
    ),
  );
}

export interface SeatConflict {
  seatId: string;
  name: string;
  /** What the server now says about it. */
  status: string;
}

/**
 * Re-check a selection against a freshly fetched map.
 *
 * Called immediately before creating the booking. Between selecting a seat and pressing
 * Continue the user may have spent minutes on the screen, and the API will reject the
 * whole booking if any one seat has gone — this turns that all-or-nothing rejection into
 * a specific, recoverable "B7 and B8 were taken" that names the seats to re-pick.
 *
 * A seat that has vanished from the map entirely (re-seated screen, pulled from sale) is
 * reported as a conflict too, not silently dropped.
 */
export function findSeatConflicts(fresh: SeatMap, selectedSeatIds: string[]): SeatConflict[] {
  const byId = new Map(flattenSeats(fresh).map((s) => [s.seat.id, s]));
  const conflicts: SeatConflict[] = [];

  for (const id of selectedSeatIds) {
    const found = byId.get(id);
    if (!found) {
      conflicts.push({ seatId: id, name: 'A selected seat', status: 'REMOVED' });
      continue;
    }
    if (found.seat.status !== 'AVAILABLE') {
      conflicts.push({
        seatId: id,
        name: `${found.rowLabel}${found.seat.label}`,
        status: found.seat.status,
      });
    }
  }
  return conflicts;
}

/**
 * Group the seats chosen on one map into booking lines, as the website does: one line per seat
 * category, `{ ticketTypeId, quantity, seatIds }` with seatIds.length === quantity (the API's
 * createBookingSchema refines on it). See bookingItemsFromSelection for a venue read block by block.
 */
export function toBookingItems(
  map: SeatMap,
  selectedSeatIds: string[],
): { ticketTypeId: string; quantity: number; seatIds: string[] }[] {
  return bookingItemsFromSelection(
    selectedSeatIds,
    rememberSeats(new Map(), map, null),
    map.categories,
  );
}

/** Total for a selection, in minor units, from the server's per-category prices. */
export function selectionTotalMinor(map: SeatMap, selectedSeatIds: string[]): number {
  const categoryBySeat = new Map(flattenSeats(map).map((s) => [s.seat.id, s.seat.categoryId]));
  const priceByCategory = new Map(map.categories.map((c) => [c.id, c.priceMinor]));
  return selectedSeatIds.reduce((sum, id) => {
    const categoryId = categoryBySeat.get(id);
    return sum + (categoryId ? (priceByCategory.get(categoryId) ?? 0) : 0);
  }, 0);
}

/**
 * The total to SHOW for a selection before the checkout's quote (#785): in an all-in market the
 * sum of all-in prices, or null (no number) if any is missing; else the same as selectionTotalMinor.
 */
export function selectionDisplayTotalMinor(map: SeatMap, selectedSeatIds: string[]): number | null {
  const categoryBySeat = new Map(flattenSeats(map).map((s) => [s.seat.id, s.seat.categoryId]));
  const priceByCategory = new Map(map.categories.map((c) => [c.id, c.priceMinor]));
  const faces = selectedSeatIds.map((id) => {
    const categoryId = categoryBySeat.get(id);
    return categoryId ? (priceByCategory.get(categoryId) ?? 0) : 0;
  });
  return seatSelectionDisplayTotal(faces, map);
}

/**
 * How many seats one order may contain.
 *
 * The API enforces maxPerOrder per ticket type; a mixed-category selection is capped by
 * the smallest of them, because the client cannot know in advance how the user will
 * spread their picks across categories. Falls back to 10, the seeded value, only when
 * no session ticket types were supplied.
 */
export function maxSelectableSeats(maxPerOrderByTicketType: number[]): number {
  if (maxPerOrderByTicketType.length === 0) return 10;
  return Math.max(1, Math.min(...maxPerOrderByTicketType));
}
