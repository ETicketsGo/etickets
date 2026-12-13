import { REVIEW_EMAIL_DATE_LIMIT, reviewFacts, type ReviewFactsInput } from './review-facts';

const d = (iso: string) => new Date(iso);
const tt = (priceMinor: number, currency = 'INR', status = 'ACTIVE') => ({
  priceMinor,
  currency,
  status,
});
const show = (start: string, end: string, ticketTypes = [tt(29_500)], status = 'SCHEDULED') => ({
  startsAt: d(start),
  endsAt: d(end),
  status,
  ticketTypes,
});
const venue = (over: Partial<NonNullable<ReviewFactsInput['venue']>> = {}) => ({
  name: 'Ravindra Bharathi',
  city: 'Hyderabad',
  country: 'IN',
  timezone: 'Asia/Kolkata',
  ...over,
});

describe('reviewFacts', () => {
  it('carries the venue, its zone and one show with a single price', () => {
    const f = reviewFacts({
      isFree: false,
      venue: venue(),
      sessions: [show('2026-12-20T12:30:00Z', '2026-12-20T14:30:00Z')],
    });
    expect(f).toMatchObject({
      venueName: 'Ravindra Bharathi',
      venueCity: 'Hyderabad',
      timeZone: 'Asia/Kolkata',
      sessionCount: 1,
      currency: 'INR',
      priceMinMinor: 29_500,
      priceMaxMinor: 29_500,
      isFree: false,
    });
  });

  it('gives the lowest and highest price across every show and ticket type', () => {
    const f = reviewFacts({
      isFree: false,
      venue: venue(),
      sessions: [
        show('2026-12-20T12:30:00Z', '2026-12-20T14:30:00Z', [tt(49_000), tt(29_500)]),
        show('2026-12-21T12:30:00Z', '2026-12-21T14:30:00Z', [
          tt(35_000),
          tt(1, 'INR', 'ARCHIVED'),
        ]),
      ],
    });
    expect(f).toMatchObject({ priceMinMinor: 29_500, priceMaxMinor: 49_000 });
  });

  it('lists only the first dates, in time order, and keeps the count and the last start', () => {
    const sessions = Array.from({ length: 9 }, (_, i) =>
      show(`2026-12-${String(28 - i).padStart(2, '0')}T12:00:00Z`, '2026-12-29T14:00:00Z'),
    );
    const f = reviewFacts({ isFree: false, venue: venue(), sessions }) as {
      sessions: { startsAt: string }[];
      sessionCount: number;
      lastStartsAt: string;
    };
    expect(f.sessionCount).toBe(9);
    expect(f.sessions).toHaveLength(REVIEW_EMAIL_DATE_LIMIT);
    expect(f.sessions[0].startsAt).toBe('2026-12-20T12:00:00.000Z');
    expect(f.lastStartsAt).toBe('2026-12-28T12:00:00.000Z');
  });

  it('does not count a cancelled show', () => {
    const f = reviewFacts({
      isFree: false,
      venue: venue(),
      sessions: [
        show('2026-12-20T12:30:00Z', '2026-12-20T14:30:00Z'),
        show('2026-12-21T12:30:00Z', '2026-12-21T14:30:00Z', [tt(1)], 'CANCELLED'),
      ],
    });
    expect(f).toMatchObject({ sessionCount: 1, priceMinMinor: 29_500 });
  });

  it('marks a free event and leaves the price out when none is set', () => {
    const f = reviewFacts({
      isFree: true,
      venue: venue(),
      sessions: [show('2026-12-20T12:30:00Z', '2026-12-20T14:30:00Z', [])],
    });
    expect(f.isFree).toBe(true);
    expect(f).not.toHaveProperty('priceMinMinor');
  });

  it('leaves the price out rather than mixing currencies', () => {
    const f = reviewFacts({
      isFree: false,
      venue: venue(),
      sessions: [show('2026-12-20T12:30:00Z', '2026-12-20T14:30:00Z', [tt(100), tt(100, 'USD')])],
    });
    expect(f).not.toHaveProperty('currency');
  });

  it('falls back to the one zone of the venue country, and to none when unknown', () => {
    const onlyCountry = reviewFacts({
      isFree: false,
      venue: venue({ timezone: null }),
      sessions: [],
    });
    expect(onlyCountry.timeZone).toBe('Asia/Kolkata');
    const unknown = reviewFacts({
      isFree: false,
      venue: venue({ timezone: null, country: 'US' }),
      sessions: [],
    });
    expect(unknown).not.toHaveProperty('timeZone');
  });

  it('takes the zone from the hall the show is in, as tickets do', () => {
    const inHall = (screen: NonNullable<ReviewFactsInput['sessions'][number]['screen']>) =>
      reviewFacts({
        isFree: false,
        venue: null,
        sessions: [{ ...show('2026-12-20T00:00:00Z', '2026-12-20T02:00:00Z'), screen }],
      }).timeZone;
    // A US cinema with a zone that was really chosen.
    expect(inHall({ venue: null, cinema: { timezone: 'America/Chicago', country: 'US' } })).toBe(
      'America/Chicago',
    );
    // The hall's venue wins over the cinema.
    expect(
      inHall({
        venue: { timezone: 'America/New_York', country: 'US' },
        cinema: { timezone: 'America/Chicago', country: 'US' },
      }),
    ).toBe('America/New_York');
    // A US cinema still on the schema default (Asia/Kolkata) is not trusted.
    expect(
      inHall({ venue: null, cinema: { timezone: 'Asia/Kolkata', country: 'US' } }),
    ).toBeUndefined();
  });
});
