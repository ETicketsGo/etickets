import { eventDetailSchema, type EventDetail } from '../schema';
import {
  SELECT_A_SEAT_FOR_EACH_TICKET,
  SeatSelectionUnavailableError,
  findSessionInEvents,
  isQuantityOnlyForSeatedSession,
  requiresSeatSelection,
  splitSeatedTicketTypes,
} from '../seating';

function makeEvent(sessions: Record<string, unknown>[]): EventDetail {
  return eventDetailSchema.parse({
    id: 'evt_1',
    title: 'Hamlet',
    slug: 'hamlet',
    experienceType: 'EVENT',
    category: 'Theatre',
    description: null,
    refundPolicy: null,
    feeMode: 'CUSTOMER_PAYS',
    venue: { id: 'v1', name: 'Hall', city: 'Pune', country: 'IN', address: null },
    organizer: { id: 'o1', name: 'Org' },
    sessions: sessions.map((s) => ({
      startsAt: '2026-10-01T14:00:00.000Z',
      endsAt: '2026-10-01T17:00:00.000Z',
      status: 'SCHEDULED',
      ticketTypes: [],
      ...s,
    })),
  });
}

describe('session contract', () => {
  it('keeps seatBased from the API', () => {
    // REGRESSION: the schema did not declare it, so Zod stripped it and a seated theatre
    // show was indistinguishable from general admission.
    const event = makeEvent([{ id: 's_seated', seatBased: true }]);
    expect(event.sessions[0].seatBased).toBe(true);
  });

  it('still parses an older API that does not send it', () => {
    expect(() => makeEvent([{ id: 's_old' }])).not.toThrow();
  });
});

describe('requiresSeatSelection', () => {
  it('follows the server when it says', () => {
    expect(requiresSeatSelection({ seatBased: true }, 'EVENT')).toBe(true);
    expect(requiresSeatSelection({ seatBased: false }, 'MOVIE')).toBe(false);
  });

  it('falls back to the experience type only when the server is silent', () => {
    expect(requiresSeatSelection({}, 'MOVIE')).toBe(true);
    expect(requiresSeatSelection(undefined, 'EVENT')).toBe(false);
  });
});

describe('isQuantityOnlyForSeatedSession', () => {
  it('blocks a quantity-only line for a seated session', () => {
    expect(isQuantityOnlyForSeatedSession({ seatBased: true }, [{ seatIds: undefined }])).toBe(
      true,
    );
    expect(isQuantityOnlyForSeatedSession({ seatBased: true }, [{ seatIds: [] }])).toBe(true);
  });

  it('lets seated lines that name their seats through', () => {
    expect(isQuantityOnlyForSeatedSession({ seatBased: true }, [{ seatIds: ['a1'] }])).toBe(false);
  });

  it('lets a standing-zone line of a seated session through by quantity, as the website sends it', () => {
    const session = {
      seatBased: true,
      ticketTypes: [
        { id: 'tt_stalls', inventoryKind: 'SEAT' },
        { id: 'tt_pit', inventoryKind: 'ZONE' },
      ],
    };
    expect(isQuantityOnlyForSeatedSession(session, [{ ticketTypeId: 'tt_pit' }])).toBe(false);
    // A seat category asked for by quantity is still refused.
    expect(isQuantityOnlyForSeatedSession(session, [{ ticketTypeId: 'tt_stalls' }])).toBe(true);
  });

  it('never blocks general admission, or a session whose seating is unknown', () => {
    expect(isQuantityOnlyForSeatedSession({ seatBased: false }, [{}])).toBe(false);
    expect(isQuantityOnlyForSeatedSession({}, [{}])).toBe(false);
    expect(isQuantityOnlyForSeatedSession(undefined, [{}])).toBe(false);
  });
});

describe('findSessionInEvents', () => {
  it('finds the session in whichever cached event holds it', () => {
    const events = [
      undefined,
      makeEvent([{ id: 's_a' }]),
      makeEvent([{ id: 's_b', seatBased: true }]),
    ];
    expect(findSessionInEvents(events, 's_b')?.seatBased).toBe(true);
    expect(findSessionInEvents(events, 'missing')).toBeUndefined();
  });
});

describe('splitSeatedTicketTypes', () => {
  it('splits seat categories from standing zones, keeping their order', () => {
    const { seats, zones } = splitSeatedTicketTypes([
      { id: 'a', inventoryKind: 'SEAT' },
      { id: 'b', inventoryKind: 'ZONE' },
      { id: 'c' },
    ]);
    expect(seats.map((t) => t.id)).toEqual(['a', 'c']);
    expect(zones.map((t) => t.id)).toEqual(['b']);
  });
});

describe('SeatSelectionUnavailableError', () => {
  it('carries the message the buyer is shown', () => {
    expect(new SeatSelectionUnavailableError().message).toBe(SELECT_A_SEAT_FOR_EACH_TICKET);
  });
});
