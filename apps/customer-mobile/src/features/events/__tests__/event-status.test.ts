import { eventDetailSchema, type EventDetail } from '../schema';
import {
  ENDED_BROWSE,
  ENDED_HINT,
  ENDED_TITLE,
  NOT_ON_SALE_YET,
  endedMessage,
  isEventEnded,
} from '../event-status';

const NOW = new Date('2026-12-03T12:00:00.000Z');

function makeEvent(
  extra: Record<string, unknown>,
  sessions: Record<string, unknown>[] = [],
): EventDetail {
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
    sessions: sessions.map((s, i) => ({
      id: `ses_${i}`,
      startsAt: '2026-12-10T14:00:00.000Z',
      endsAt: '2026-12-10T17:00:00.000Z',
      status: 'SCHEDULED',
      ticketTypes: [],
      ...s,
    })),
    ...extra,
  });
}

describe('isEventEnded', () => {
  it('trusts the API: ended with no sessions is ended', () => {
    const event = makeEvent({ ended: true, endedAt: '2026-11-01T22:00:00.000Z' });
    expect(event.ended).toBe(true);
    expect(event.endedAt).toBe('2026-11-01T22:00:00.000Z');
    expect(isEventEnded(event, NOW)).toBe(true);
  });

  it('a future event with no sessions yet is NOT ended (still "not on sale yet")', () => {
    expect(isEventEnded(makeEvent({ ended: false, endedAt: null }), NOW)).toBe(false);
    // An older API sends neither field.
    expect(isEventEnded(makeEvent({}), NOW)).toBe(false);
  });

  it('an event with an upcoming date is not ended', () => {
    expect(isEventEnded(makeEvent({ ended: false }, [{}]), NOW)).toBe(false);
  });

  it('every listed date finished counts as ended even without the flag', () => {
    const past = { startsAt: '2026-11-01T14:00:00.000Z', endsAt: '2026-11-01T17:00:00.000Z' };
    expect(isEventEnded(makeEvent({}, [past, past]), NOW)).toBe(true);
  });

  it('one past date and one future date is not ended', () => {
    const past = { startsAt: '2026-11-01T14:00:00.000Z', endsAt: '2026-11-01T17:00:00.000Z' };
    expect(isEventEnded(makeEvent({}, [past, {}]), NOW)).toBe(false);
  });

  it('a date still in progress is not ended', () => {
    const running = { startsAt: '2026-12-03T11:00:00.000Z', endsAt: '2026-12-03T13:00:00.000Z' };
    expect(isEventEnded(makeEvent({}, [running]), NOW)).toBe(false);
  });
});

describe('endedMessage', () => {
  const fmt = (v: string) => `<${v.slice(0, 10)}>`;

  it('names the date it ended on', () => {
    expect(endedMessage('2026-11-01T22:00:00.000Z', fmt)).toBe(
      'It ended on <2026-11-01>. Tickets are no longer on sale.',
    );
  });

  it('falls back to the hint without a usable date', () => {
    expect(endedMessage(null, fmt)).toBe(ENDED_HINT);
    expect(endedMessage(undefined, fmt)).toBe(ENDED_HINT);
    expect(endedMessage('not a date', fmt)).toBe(ENDED_HINT);
  });
});

describe('copy', () => {
  it('ended and not-yet say different things', () => {
    expect(ENDED_TITLE).toBe('This event has ended');
    expect(ENDED_HINT).not.toMatch(/yet/);
    expect(NOT_ON_SALE_YET).toBe('Tickets are not on sale for this event yet.');
  });

  it('is plain ASCII (house rule)', () => {
    for (const s of [ENDED_TITLE, ENDED_HINT, ENDED_BROWSE, NOT_ON_SALE_YET]) {
      expect(s).toMatch(/^[\x20-\x7e]*$/);
    }
  });
});
