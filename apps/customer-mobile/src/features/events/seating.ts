import { t } from '@/i18n';
import type { EventDetail, EventSession, TicketType } from './schema';

/**
 * What the app says when a seated show is asked for by quantity, in the website's words.
 *
 * A seat on a seated show is chosen on its map (a cinema grid, or a block of a theatre, arena or
 * stadium). Asking the API for "two tickets" without naming the seats is refused at the last
 * step, after the buyer has typed their details; saying so before anything is held is the
 * honest version of that refusal.
 */
export const SELECT_A_SEAT_FOR_EACH_TICKET = 'Please select a seat for each ticket.';

export class SeatSelectionUnavailableError extends Error {
  constructor() {
    // The message is read when the error is shown, in the language in use at that moment.
    super(t('storefront.seats.selectSeat'));
    this.name = 'SeatSelectionUnavailableError';
  }
}

/** A standing zone of a seated show: bought by quantity, never on the seat map. */
export function isZoneTicket(t: Pick<TicketType, 'inventoryKind'>): boolean {
  return t.inventoryKind === 'ZONE';
}

/**
 * A seated session's ticket types, split as the website's event page splits them: the seat
 * categories (listed with their prices, chosen on the map) and the standing zones (chosen by
 * quantity on the event page).
 */
export function splitSeatedTicketTypes<T extends Pick<TicketType, 'inventoryKind'>>(
  types: readonly T[],
): { seats: T[]; zones: T[] } {
  return {
    seats: types.filter((t) => !isZoneTicket(t)),
    zones: types.filter(isZoneTicket),
  };
}

/**
 * Whether booking this session means choosing seats.
 *
 * The server's `seatBased` decides when it is sent. Only an older API that omits it falls
 * back to the experience type, which is how the app decided before sessions said so.
 */
export function requiresSeatSelection(
  session: Pick<EventSession, 'seatBased'> | undefined,
  experienceType: string | undefined,
): boolean {
  if (typeof session?.seatBased === 'boolean') return session.seatBased;
  return experienceType === 'MOVIE';
}

/**
 * True when a booking would ask for seats on a seated session without naming them.
 *
 * Only an explicit `seatBased: true` blocks: an unknown answer lets the request through and
 * the API remains the authority, rather than the app refusing a sale it cannot be sure of. A
 * standing-zone line has no seats by design (the website sends it by quantity), so it passes.
 */
export function isQuantityOnlyForSeatedSession(
  session:
    | (Pick<EventSession, 'seatBased'> & {
        ticketTypes?: readonly Pick<TicketType, 'id' | 'inventoryKind'>[];
      })
    | undefined,
  items: readonly { ticketTypeId?: string; seatIds?: string[] }[],
): boolean {
  if (session?.seatBased !== true) return false;
  const zones = new Set((session.ticketTypes ?? []).filter(isZoneTicket).map((t) => t.id));
  return items.some(
    (item) => !item.seatIds?.length && !(item.ticketTypeId && zones.has(item.ticketTypeId)),
  );
}

/** The session with this id, from whichever loaded event carries it. */
export function findSessionInEvents(
  events: readonly (EventDetail | undefined)[],
  sessionId: string,
): EventSession | undefined {
  for (const event of events) {
    const found = event?.sessions?.find((s) => s.id === sessionId);
    if (found) return found;
  }
  return undefined;
}
