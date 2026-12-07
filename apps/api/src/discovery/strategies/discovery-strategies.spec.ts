import { TrendingStrategy } from './trending.strategy';
import { PopularStrategy } from './popular.strategy';
import { WeekendStrategy, weekendWindow } from './weekend.strategy';
import { NewReleasesStrategy } from './new-releases.strategy';
import { NearbyStrategy } from './nearby.strategy';
import { OrganizerSpotlightStrategy } from './organizer-spotlight.strategy';
import { VenueSpotlightStrategy } from './venue-spotlight.strategy';
import { RecommendedStrategy } from './recommended.strategy';

const NOW = new Date('2026-07-13T12:00:00.000Z');

const eventCard = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Event ${id}`,
  slug: `event-${id}`,
  category: 'Music',
  venue: { name: 'Hall', city: 'BLR', country: 'IN' },
  organizer: 'Org',
  nextSessionAt: null as Date | string | null,
  fromPriceMinor: 10000,
  currency: 'INR',
  ...extra,
});

const movieCard = (id: string) => ({
  id,
  title: `Movie ${id}`,
  slug: `movie-${id}`,
  posterUrl: null,
  certificate: 'UA',
  language: 'en',
  genres: ['drama'],
  runtimeMinutes: 120,
});

describe('TrendingStrategy', () => {
  it('ranks only events selling now, and counts only recent bookings', async () => {
    const publicEvents = {
      list: jest.fn().mockResolvedValue({
        data: [eventCard('e1'), eventCard('e2'), eventCard('e3')],
        meta: {},
      }),
    };
    const groupBy = jest.fn().mockResolvedValue([
      { eventId: 'e2', _count: { _all: 9 } },
      { eventId: 'e3', _count: { _all: 3 } },
    ]);
    const strategy = new TrendingStrategy({ booking: { groupBy } } as never, publicEvents as never);

    const section = await strategy.discover({ now: NOW });

    expect(section).toMatchObject({ key: 'trending', kind: 'events', title: expect.any(String) });
    // e1 has no recent bookings: it is on sale, but it is not trending.
    expect((section.items as { id: string }[]).map((i) => i.id)).toEqual(['e2', 'e3']);
    // Only bookings from the last two weeks count.
    const since = groupBy.mock.calls[0][0].where.createdAt.gte as Date;
    expect(NOW.getTime() - since.getTime()).toBe(14 * 24 * 60 * 60 * 1000);
  });

  it('is empty, so never drawn, when nothing is selling', async () => {
    const publicEvents = {
      list: jest.fn().mockResolvedValue({ data: [eventCard('e1'), eventCard('e2')], meta: {} }),
    };
    const prisma = {
      booking: { groupBy: jest.fn().mockResolvedValue([{ eventId: 'e1', _count: { _all: 2 } }]) },
    };
    const strategy = new TrendingStrategy(prisma as never, publicEvents as never);
    expect((await strategy.discover({ now: NOW })).items).toEqual([]);
  });
});

describe('PopularStrategy', () => {
  it('orders events that have sold by confirmed-booking count, and leaves out the rest', async () => {
    const publicEvents = {
      list: jest
        .fn()
        .mockResolvedValue({ data: [eventCard('e1'), eventCard('e2'), eventCard('e3')], meta: {} }),
    };
    const groupBy = jest.fn().mockResolvedValue([
      { eventId: 'e1', _count: { _all: 5 } },
      { eventId: 'e2', _count: { _all: 4 } },
      { eventId: 'e3', _count: { _all: 12 } },
    ]);
    const strategy = new PopularStrategy({ booking: { groupBy } } as never, publicEvents as never);

    const section = await strategy.discover({ now: NOW });

    expect(section.key).toBe('popular');
    expect((section.items as { id: string }[]).map((i) => i.id)).toEqual(['e3', 'e1']);
    // Every confirmed booking counts, however old.
    expect(groupBy.mock.calls[0][0].where.createdAt).toBeUndefined();
  });
});

describe('weekendWindow', () => {
  const iso = (w: { dateFrom: Date; dateTo: Date }) => [
    w.dateFrom.toISOString(),
    w.dateTo.toISOString(),
  ];

  it('is Saturday and Sunday on the Hyderabad clock, not on UTC', () => {
    // Wednesday 15 July 2026. Saturday 00:00 IST is Friday 18:30 UTC.
    expect(iso(weekendWindow(new Date('2026-07-15T09:00:00Z'), 'Asia/Kolkata'))).toEqual([
      '2026-07-17T18:30:00.000Z',
      '2026-07-19T18:29:59.999Z',
    ]);
  });

  it('is Saturday and Sunday on the Boise clock, so Friday night is not the weekend', () => {
    // Saturday 00:00 MDT is 06:00 UTC; a Friday 19:00 show (Saturday 01:00 UTC) is outside.
    const w = weekendWindow(new Date('2026-07-15T09:00:00Z'), 'America/Boise');
    expect(iso(w)).toEqual(['2026-07-18T06:00:00.000Z', '2026-07-20T05:59:59.999Z']);
    expect(new Date('2026-07-18T01:00:00Z') < w.dateFrom).toBe(true);
  });

  it('starts now once the weekend has begun on the local clock', () => {
    // Friday 20:00 UTC is already Saturday 01:30 in Hyderabad.
    const now = new Date('2026-07-17T20:00:00Z');
    expect(iso(weekendWindow(now, 'Asia/Kolkata'))).toEqual([
      now.toISOString(),
      '2026-07-19T18:29:59.999Z',
    ]);
  });

  it('on a Sunday is the weekend in progress', () => {
    const now = new Date('2026-07-19T04:30:00Z'); // Sunday 10:00 IST
    expect(weekendWindow(now, 'Asia/Kolkata').dateTo.toISOString()).toBe(
      '2026-07-19T18:29:59.999Z',
    );
  });

  it('follows the clock across the end of daylight saving', () => {
    // Denver leaves MDT on Sunday 1 November 2026: Saturday starts at 06:00 UTC, Monday at 07:00.
    expect(iso(weekendWindow(new Date('2026-10-28T12:00:00Z'), 'America/Denver'))).toEqual([
      '2026-10-31T06:00:00.000Z',
      '2026-11-02T06:59:59.999Z',
    ]);
  });

  it('reads UTC when no zone is given', () => {
    expect(iso(weekendWindow(new Date('2026-07-15T09:00:00Z')))).toEqual([
      '2026-07-18T00:00:00.000Z',
      '2026-07-19T23:59:59.999Z',
    ]);
  });
});

describe('WeekendStrategy', () => {
  const zoned = (id: string, timezone: string | null, at: string) =>
    eventCard(id, {
      venue: { name: 'Hall', city: 'X', country: 'US', timezone },
      nextSessionAt: at,
    });

  it('asks once per zone in the place, and keeps each event only from its own zone', async () => {
    const boise = zoned('boise', 'America/Boise', '2026-07-18T20:00:00Z');
    const ny = zoned('ny', 'America/New_York', '2026-07-18T16:00:00Z');
    const publicEvents = {
      // Both answers carry both events; only the event in the asked zone may be kept from each.
      list: jest.fn().mockResolvedValue({ data: [boise, ny], meta: {} }),
    };
    const prisma = {
      venue: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ timezone: 'America/Boise' }, { timezone: 'America/New_York' }]),
      },
    };
    const strategy = new WeekendStrategy(prisma as never, publicEvents as never);

    const section = await strategy.discover({ country: 'US', now: NOW });

    expect(section).toMatchObject({ key: 'weekend', kind: 'events' });
    expect(publicEvents.list).toHaveBeenCalledTimes(2);
    const windows = publicEvents.list.mock.calls.map(([a]) => a.dateFrom.toISOString());
    // NOW is Monday 13 July 2026: Saturday 18th at 00:00 in Boise (06:00Z) and New York (04:00Z).
    expect(windows).toEqual(['2026-07-18T06:00:00.000Z', '2026-07-18T04:00:00.000Z']);
    // Soonest first, each once.
    expect((section.items as { id: string }[]).map((i) => i.id)).toEqual(['ny', 'boise']);
  });

  it('reads a place with no venue zones on UTC, as before', async () => {
    const publicEvents = {
      list: jest.fn().mockResolvedValue({ data: [eventCard('e1')], meta: {} }),
    };
    const prisma = { venue: { findMany: jest.fn().mockResolvedValue([]) } };
    const strategy = new WeekendStrategy(prisma as never, publicEvents as never);

    const section = await strategy.discover({ now: NOW });

    expect((section.items as { id: string }[]).map((i) => i.id)).toEqual(['e1']);
    expect(publicEvents.list.mock.calls[0][0].dateFrom.toISOString()).toBe(
      '2026-07-18T00:00:00.000Z',
    );
  });
});

describe('NewReleasesStrategy', () => {
  it('returns a movies section from PublicMoviesService.list', async () => {
    const publicMovies = { list: jest.fn().mockResolvedValue([movieCard('m1'), movieCard('m2')]) };
    const strategy = new NewReleasesStrategy(publicMovies as never);

    const section = await strategy.discover({ now: NOW });

    expect(section).toMatchObject({ key: 'new-releases', kind: 'movies' });
    expect(section.items).toHaveLength(2);
  });
});

describe('NearbyStrategy', () => {
  it('is empty (and calls no query) without a city', async () => {
    const publicEvents = { list: jest.fn() };
    const strategy = new NearbyStrategy(publicEvents as never);

    const section = await strategy.discover({ now: NOW });

    expect(section.items).toEqual([]);
    expect(publicEvents.list).not.toHaveBeenCalled();
  });

  it('filters events by city when a city is provided', async () => {
    const publicEvents = {
      list: jest.fn().mockResolvedValue({ data: [eventCard('e1')], meta: {} }),
    };
    const strategy = new NearbyStrategy(publicEvents as never);

    const section = await strategy.discover({ now: NOW, city: 'BLR' });

    expect(section.kind).toBe('events');
    expect(section.items).toHaveLength(1);
    expect(publicEvents.list).toHaveBeenCalledWith(expect.objectContaining({ city: 'BLR' }));
  });
});

describe('OrganizerSpotlightStrategy', () => {
  it('maps approved organizations to verified spotlight items with counts', async () => {
    const prisma = {
      organization: {
        findMany: jest.fn().mockResolvedValue([{ id: 'o1', name: 'Acme', _count: { events: 4 } }]),
      },
    };
    const strategy = new OrganizerSpotlightStrategy(prisma as never);

    const section = await strategy.discover({ now: NOW });

    expect(section).toMatchObject({ key: 'organizer-spotlight', kind: 'organizers' });
    expect(section.items[0]).toEqual({ id: 'o1', name: 'Acme', verified: true, eventCount: 4 });
  });
});

describe('VenueSpotlightStrategy', () => {
  it('maps venues with published events to spotlight items', async () => {
    const prisma = {
      venue: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'v1', name: 'Arena', city: 'BLR', country: 'IN', _count: { events: 2 } },
          ]),
      },
    };
    const strategy = new VenueSpotlightStrategy(prisma as never);

    const section = await strategy.discover({ now: NOW });

    expect(section).toMatchObject({ key: 'venue-spotlight', kind: 'venues' });
    expect(section.items[0]).toEqual({
      id: 'v1',
      name: 'Arena',
      city: 'BLR',
      country: 'IN',
      eventCount: 2,
    });
  });
});

describe('RecommendedStrategy', () => {
  it('recommends nothing while nothing about the reader is known, so it is never drawn', async () => {
    const section = await new RecommendedStrategy().discover();
    expect(section).toEqual({
      key: 'recommended',
      title: 'Recommended for you',
      kind: 'events',
      items: [],
    });
  });
});
