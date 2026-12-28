import { PublicEventsService } from './public-events.service';
import { AdvertisedPriceService } from '../pricing/advertised-price.service';

/**
 * The in-person city clause. It sits inside AND/OR beside the online branch (online and hybrid
 * events are listed in every city of their country), so the test reads it from there.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const cityVenue = (where: any) => where.AND?.[0]?.OR?.[0]?.venue ?? where.venue;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const onlineBranch = (where: any) => where.AND?.[0]?.OR?.[1];

// PRICE_DISPLAY_MODE defaults to `itemised`, in which the advertised-price service returns
// prices exactly as stored and never touches the database. Passing the real service (rather
// than a stub returning a fixed number) keeps these tests honest about the default: if the
// default ever changed to all_in, the price assertions here would move and say so.
const advertised = new AdvertisedPriceService(
  { feeRule: { findMany: async () => [] } } as never,
  { get: () => undefined } as never,
);

describe('PublicEventsService.list search', () => {
  function makeService() {
    const count = jest.fn().mockReturnValue(0);
    const findMany = jest.fn().mockReturnValue([]);
    const prisma = {
      event: { count, findMany },
      $transaction: jest.fn().mockResolvedValue([0, []]),
    };
    return { service: new PublicEventsService(prisma as never, advertised), count, findMany };
  }

  it('matches q against title, organizer name, and venue name/city', async () => {
    const { service, count } = makeService();

    await service.list({ q: 'jazz', page: 1, pageSize: 10 });

    const where = count.mock.calls[0][0].where;
    expect(Array.isArray(where.OR)).toBe(true);
    expect(where.OR).toHaveLength(4);
    expect(where.OR).toEqual(
      expect.arrayContaining([
        { title: { contains: 'jazz', mode: 'insensitive' } },
        { organization: { name: { contains: 'jazz', mode: 'insensitive' } } },
        { venue: { name: { contains: 'jazz', mode: 'insensitive' } } },
        { venue: { city: { contains: 'jazz', mode: 'insensitive' } } },
      ]),
    );
  });

  it('omits the OR clause when q is absent (existing behaviour preserved)', async () => {
    const { service, count } = makeService();

    await service.list({ page: 1, pageSize: 10, category: 'Music' });

    const where = count.mock.calls[0][0].where;
    expect(where.OR).toBeUndefined();
    expect(where.category).toEqual({ equals: 'Music', mode: 'insensitive' });
  });
});

describe('PublicEventsService.list place scope', () => {
  function makeService() {
    const count = jest.fn().mockReturnValue(0);
    const prisma = {
      event: { count, findMany: jest.fn().mockReturnValue([]) },
      $transaction: jest.fn().mockResolvedValue([0, []]),
    };
    return { service: new PublicEventsService(prisma as never, advertised), count };
  }

  it('answers "the rest of the country": every spelling of it, without the selected city', async () => {
    const { service, count } = makeService();
    await service.list({ page: 1, pageSize: 8, country: 'IN', excludeCity: 'Hyderabad' });
    expect(count.mock.calls[0][0].where.venue).toEqual({
      country: { in: expect.arrayContaining(['in', 'india']), mode: 'insensitive' },
      NOT: { city: { equals: 'Hyderabad', mode: 'insensitive' } },
    });
  });

  it('does not exclude anything unless asked, so the country scope is unchanged', async () => {
    const { service, count } = makeService();
    await service.list({ page: 1, pageSize: 8, country: 'IN' });
    expect(count.mock.calls[0][0].where.venue).toEqual({
      country: { in: expect.arrayContaining(['in', 'india']), mode: 'insensitive' },
    });
  });

  it('ignores excludeCity when a city is named: that city is the one wanted', async () => {
    const { service, count } = makeService();
    await service.list({ page: 1, pageSize: 8, city: 'Mumbai', excludeCity: 'Mumbai' });
    expect(JSON.stringify(cityVenue(count.mock.calls[0][0].where))).not.toContain('NOT');
  });
});

describe('PublicEventsService.categoriesWithCounts', () => {
  it('returns categories sorted by count desc then name asc', async () => {
    const prisma = {
      event: {
        groupBy: jest.fn().mockResolvedValue([
          { category: 'Comedy', _count: { _all: 2 } },
          { category: 'Music', _count: { _all: 5 } },
          { category: 'Arts', _count: { _all: 2 } },
        ]),
      },
    };
    const service = new PublicEventsService(prisma as never, advertised);

    const result = await service.categoriesWithCounts();

    expect(result).toEqual([
      { category: 'Music', count: 5 },
      { category: 'Arts', count: 2 },
      { category: 'Comedy', count: 2 },
    ]);
  });
});

describe('PublicEventsService.list geography', () => {
  function makeService() {
    const count = jest.fn().mockReturnValue(0);
    const findMany = jest.fn().mockReturnValue([]);
    const prisma = {
      event: { count, findMany },
      $transaction: jest.fn().mockResolvedValue([0, []]),
    };
    return { service: new PublicEventsService(prisma as never, advertised), count, findMany };
  }

  it('scopes to a country by every spelling of it, so `IN` finds venues stored as `India`', async () => {
    const { service, count } = makeService();

    await service.list({ country: 'IN', page: 1, pageSize: 10 });

    const venue = count.mock.calls[0][0].where.venue;
    expect(venue.country.mode).toBe('insensitive');
    expect(venue.country.in).toEqual(expect.arrayContaining(['in', 'india']));
  });

  it('lets a city win over a country instead of ANDing the two', async () => {
    /*
      The failure this prevents: a header says US, the customer picks Mumbai, and the query
      asks for a Mumbai in the United States — an empty page for a city they chose by hand.
      The narrower intent is the real one.
    */
    const { service, count } = makeService();

    await service.list({ city: 'Mumbai', country: 'US', page: 1, pageSize: 10 });

    const venue = cityVenue(count.mock.calls[0][0].where);
    expect(venue).toEqual({ city: { equals: 'Mumbai', mode: 'insensitive' } });
    expect(venue.country).toBeUndefined();
  });

  it('narrows a city to its own country and state, telling same-named places apart', async () => {
    const { service, count } = makeService();
    await service.list({
      city: 'Springfield',
      cityCountry: 'US',
      region: 'Illinois',
      country: 'IN', // a stale visitor scope: still ignored when a city is chosen
      page: 1,
      pageSize: 10,
    });
    const venue = cityVenue(count.mock.calls[0][0].where);
    expect(venue.city).toEqual({ equals: 'Springfield', mode: 'insensitive' });
    expect(venue.country.in).toEqual(expect.arrayContaining(['us', 'united states']));
    // A venue that never recorded its state is kept, not hidden.
    expect(venue.OR).toEqual([
      { region: { equals: 'Illinois', mode: 'insensitive' } },
      { region: null },
    ]);
  });

  it('lists online and hybrid events in every city of their own country, never another (PROD, 2026-11-05)', async () => {
    /*
      The PROD case: an online US event was missing for a buyer who chose Meridian, because
      its venue city ("Online") never equals "Meridian". Online events now match any city of
      their country, and only that country, so a US event cannot reach an Indian city.
    */
    const { service, count } = makeService();
    await service.list({ city: 'Meridian', cityCountry: 'US', page: 1, pageSize: 10 });
    const online = onlineBranch(count.mock.calls[0][0].where);
    expect(online.attendanceMode).toEqual({ in: ['ONLINE', 'HYBRID'] });
    expect(online.venue.country.in).toEqual(expect.arrayContaining(['us', 'united states']));
    expect(online.venue.country.in).not.toContain('india');
    expect(cityVenue(count.mock.calls[0][0].where).city).toEqual({
      equals: 'Meridian',
      mode: 'insensitive',
    });
  });

  it('adds no online branch when the city has no known country (no market, no leak)', async () => {
    const { service, count } = makeService();
    await service.list({ city: 'Meridian', page: 1, pageSize: 10 });
    expect(onlineBranch(count.mock.calls[0][0].where)).toBeUndefined();
  });

  it('applies no geography at all when neither is given', async () => {
    const { service, count } = makeService();

    await service.list({ page: 1, pageSize: 10 });

    expect(count.mock.calls[0][0].where.venue).toBeUndefined();
  });
});

describe('PublicEventsService.list only offers what can still be attended', () => {
  function makeService() {
    const count = jest.fn().mockReturnValue(0);
    const findMany = jest.fn().mockReturnValue([]);
    const prisma = {
      event: { count, findMany },
      $transaction: jest.fn().mockResolvedValue([0, []]),
    };
    return { service: new PublicEventsService(prisma as never, advertised), count, findMany };
  }

  it('requires an upcoming session', async () => {
    const { service, count } = makeService();
    const before = new Date();

    await service.list({ page: 1, pageSize: 10 });

    const gte = count.mock.calls[0][0].where.sessions.some.OR[0].startsAt.gte as Date;
    expect(gte.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
  });

  it('reads the price and date off the next session, not the first one ever scheduled', async () => {
    /*
      A run of shows that opened last month used to advertise its opening night — a date
      already past — as the thing you were about to buy. Single-session events hid it,
      which is why it survived: it only appears on the multi-date runs that theatres and
      cinemas exist to sell.
    */
    const { service, findMany } = makeService();
    const before = new Date();

    await service.list({ page: 1, pageSize: 10 });

    const sessions = findMany.mock.calls[0][0].include.sessions;
    expect(sessions.orderBy).toEqual({ startsAt: 'asc' });
    expect((sessions.where.OR[0].startsAt.gte as Date).getTime()).toBeGreaterThanOrEqual(
      before.getTime() - 1000,
    );
  });

  it('narrows to a requested date range but never widens back into the past', async () => {
    const { service, count } = makeService();
    const lastYear = new Date(Date.now() - 365 * 24 * 3600 * 1000);
    const before = new Date();

    await service.list({ dateFrom: lastYear, page: 1, pageSize: 10 });

    const gte = count.mock.calls[0][0].where.sessions.some.OR[0].startsAt.gte as Date;
    expect(gte.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
  });

  it('honours a future date range as given', async () => {
    const { service, count } = makeService();
    const nextMonth = new Date(Date.now() + 30 * 24 * 3600 * 1000);

    await service.list({ dateFrom: nextMonth, page: 1, pageSize: 10 });

    expect(count.mock.calls[0][0].where.sessions.some.OR[0].startsAt.gte).toEqual(nextMonth);
  });

  it('filters free events on the declared flag rather than on a zero price', async () => {
    // Free-ness is a property the organizer declares. Inferring it from a ticket type
    // priced at zero would also catch a paid event whose comp tier happens to be free.
    const { service, count } = makeService();

    await service.list({ freeOnly: true, page: 1, pageSize: 10 });

    expect(count.mock.calls[0][0].where.isFree).toBe(true);
  });

  it('does not mention isFree when the filter is off', async () => {
    const { service, count } = makeService();

    await service.list({ page: 1, pageSize: 10 });

    expect(count.mock.calls[0][0].where.isFree).toBeUndefined();
  });
});

describe('PublicEventsService only lists dates that are still on', () => {
  function makeService() {
    const count = jest.fn().mockReturnValue(0);
    const findMany = jest.fn().mockReturnValue([]);
    const prisma = {
      event: { count, findMany },
      $transaction: jest.fn().mockResolvedValue([0, []]),
    };
    return { service: new PublicEventsService(prisma as never, advertised), count, findMany };
  }

  it('does not list an event whose only future dates are cancelled', async () => {
    const { service, count } = makeService();
    await service.list({ page: 1, pageSize: 10 });
    expect(count.mock.calls[0][0].where.sessions.some.status).toEqual({
      in: ['SCHEDULED', 'PAUSED'],
    });
  });

  it('takes the next date from a session that is on, and the price from a ticket on sale', async () => {
    const { service, findMany } = makeService();
    await service.list({ page: 1, pageSize: 10 });
    const sessions = findMany.mock.calls[0][0].include.sessions;
    expect(sessions.where.status).toEqual({ in: ['SCHEDULED', 'PAUSED'] });
    expect(sessions.include.ticketTypes.where).toEqual({ status: 'ACTIVE' });
  });

  it('applies the same rule on an organizer’s public page', async () => {
    // Found by the review: the organizer page took each event's first session ever, past or
    // cancelled, and its cheapest ticket type whatever its status.
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = {
      organization: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'o1', name: 'Org', status: 'APPROVED', createdAt: new Date() }),
      },
      event: { findMany, count: jest.fn().mockResolvedValue(0) },
    };
    const service = new PublicEventsService(prisma as never, advertised);
    await service.organizer('o1');
    const sessions = findMany.mock.calls[0][0].include.sessions;
    expect(sessions.where.status).toEqual({ in: ['SCHEDULED', 'PAUSED'] });
    expect(sessions.where.OR[0].startsAt.gte).toBeInstanceOf(Date);
    expect(sessions.include.ticketTypes.where).toEqual({ status: 'ACTIVE' });
  });
});

describe('PublicEventsService.getBySlug', () => {
  it('offers only ticket types that are on sale', async () => {
    // The organizer's off-sale switch was stored and never read: the page kept offering it.
    const findUnique = jest.fn().mockResolvedValue({
      id: 'e1',
      slug: 'e1',
      title: 'Gig',
      status: 'PUBLISHED',
      isFree: false,
      images: [],
      venue: null,
      organization: { id: 'o1', name: 'Org', cashPaymentsEnabled: false, status: 'APPROVED' },
      sessions: [],
    });
    const service = new PublicEventsService(
      {
        event: { findUnique },
        eventSession: { findFirst: jest.fn().mockResolvedValue(null) },
      } as never,
      advertised,
    );

    await service.getBySlug('e1');

    expect(findUnique.mock.calls[0][0].include.sessions.include.ticketTypes.where).toEqual({
      status: 'ACTIVE',
    });
  });

  it('offers only dates that are still on', async () => {
    /*
      Found on QA: every session came back, so the event page preselected one already past,
      priced it, enabled "Continue to payment" and let the quote fail with a 409. The same
      "still on" rule as the listing — upcoming, and SCHEDULED or PAUSED.
    */
    const findUnique = jest.fn().mockResolvedValue({
      id: 'e1',
      slug: 'e1',
      title: 'Gig',
      status: 'PUBLISHED',
      isFree: false,
      images: [],
      venue: null,
      organization: { id: 'o1', name: 'Org', cashPaymentsEnabled: false, status: 'APPROVED' },
      sessions: [],
    });
    const service = new PublicEventsService(
      {
        event: { findUnique },
        eventSession: { findFirst: jest.fn().mockResolvedValue(null) },
      } as never,
      advertised,
    );
    const before = new Date();

    await service.getBySlug('e1');

    const where = findUnique.mock.calls[0][0].include.sessions.where;
    expect(where.status).toEqual({ in: ['SCHEDULED', 'PAUSED'] });
    expect((where.OR[0].startsAt.gte as Date).getTime()).toBeGreaterThanOrEqual(
      before.getTime() - 1000,
    );
  });

  describe('the zone each time is printed in', () => {
    /*
      Found on QA in a Denver browser: the event page printed a show as "Wed 28 Oct 2026,
      10:04 pm" while its confirmation printed "Thu 29 Oct 2026, 9:34 am GMT+5:30". The page
      had only the venue row's zone column; the booking reads cinema, then venue, then country.
    */
    const detail = (venue: unknown, sessions: unknown[]) =>
      jest.fn().mockResolvedValue({
        id: 'e1',
        slug: 'e1',
        title: 'Gig',
        status: 'PUBLISHED',
        isFree: false,
        images: [],
        venue,
        organization: { id: 'o1', name: 'Org', cashPaymentsEnabled: false, status: 'APPROVED' },
        sessions,
      });
    const session = (screen: unknown) => ({
      id: 's1',
      startsAt: new Date('2026-10-29T04:04:00Z'),
      endsAt: new Date('2026-10-29T06:04:00Z'),
      status: 'SCHEDULED',
      screenId: screen ? 'sc1' : null,
      screen,
      ticketTypes: [],
      showZones: [],
    });

    it("gives a show in a cinema screen the venue's clock, as its booking does (T2)", async () => {
      // The cinema row kept the schema default Asia/Kolkata; the venue is where the show is.
      const findUnique = detail(
        { name: 'Hall', city: 'Meridian', country: 'United States', timezone: 'America/Denver' },
        [session({ cinema: { timezone: 'Asia/Kolkata' } })],
      );
      const service = new PublicEventsService(
        {
          event: { findUnique },
          eventSession: { findFirst: jest.fn().mockResolvedValue(null) },
        } as never,
        advertised,
      );
      const event = await service.getBySlug('e1');
      expect(findUnique.mock.calls[0][0].include.sessions.include.screen).toEqual({
        select: {
          venue: { select: { timezone: true, country: true } },
          cinema: { select: { timezone: true, country: true } },
        },
      });
      expect(event.sessions[0].timeZone).toBe('America/Denver');
      expect(event.timeZone).toBe('America/Denver');
    });

    it('uses a chosen cinema zone when the venue has none', async () => {
      const findUnique = detail(
        { name: 'Hall', city: 'Chicago', country: 'United States', timezone: null },
        [session({ cinema: { timezone: 'America/Chicago' } })],
      );
      const service = new PublicEventsService(
        {
          event: { findUnique },
          eventSession: { findFirst: jest.fn().mockResolvedValue(null) },
        } as never,
        advertised,
      );
      const event = await service.getBySlug('e1');
      expect(event.sessions[0].timeZone).toBe('America/Chicago');
    });

    it('falls back to the venue country when the venue row has no zone', async () => {
      const findUnique = detail(
        { name: 'Hall', city: 'Hyderabad', country: 'India', timezone: null },
        [session(null)],
      );
      const service = new PublicEventsService(
        {
          event: { findUnique },
          eventSession: { findFirst: jest.fn().mockResolvedValue(null) },
        } as never,
        advertised,
      );
      const event = await service.getBySlug('e1');
      expect(event.timeZone).toBe('Asia/Kolkata');
      expect(event.sessions[0].timeZone).toBe('Asia/Kolkata');
      // The stored column is returned as stored: the resolved answer is a separate field.
      expect(event.venue).toMatchObject({ timezone: null });
    });

    it('says nothing rather than guess for a country with more than one zone', async () => {
      const findUnique = detail(
        { name: 'Hall', city: 'Boise', country: 'United States', timezone: null },
        [session(null)],
      );
      const service = new PublicEventsService(
        {
          event: { findUnique },
          eventSession: { findFirst: jest.fn().mockResolvedValue(null) },
        } as never,
        advertised,
      );
      const event = await service.getBySlug('e1');
      expect(event.timeZone).toBeNull();
      expect(event.sessions[0].timeZone).toBeNull();
    });
  });
});

describe('PublicEventsService.getBySlug for an event that has ended', () => {
  const base = {
    id: 'e1',
    slug: 'e1',
    title: 'Gig',
    isFree: true,
    images: [],
    venue: null,
    publishedAt: new Date('2026-01-01T00:00:00Z'),
    pausedByAdminAt: null,
    organization: { id: 'o1', name: 'Org', cashPaymentsEnabled: false, status: 'APPROVED' },
    sessions: [],
  };
  const endedAt = new Date('2026-02-01T22:00:00Z');
  function serviceFor(event: unknown, last: { endsAt: Date } | null = { endsAt: endedAt }) {
    const findUnique = jest.fn().mockResolvedValue(event);
    const findFirst = jest.fn().mockResolvedValue(last);
    const service = new PublicEventsService(
      { event: { findUnique }, eventSession: { findFirst } } as never,
      advertised,
    );
    return { service, findFirst };
  }

  it('answers for a COMPLETED event that was published, marked as ended with nothing to buy', async () => {
    const { service, findFirst } = serviceFor({ ...base, status: 'COMPLETED' });
    const event = await service.getBySlug('e1');
    expect(event.ended).toBe(true);
    expect(event.endedAt).toEqual(endedAt);
    expect(event.sessions).toEqual([]);
    // The last date that actually happened: a cancelled one is not when the event ended.
    expect(findFirst.mock.calls[0][0].where).toEqual({
      eventId: 'e1',
      status: { not: 'CANCELLED' },
    });
  });

  it('marks a PUBLISHED event whose last date is over as ended before the worker does', async () => {
    const { service } = serviceFor({ ...base, status: 'PUBLISHED' });
    const event = await service.getBySlug('e1');
    expect(event.ended).toBe(true);
  });

  it('does not call an event with nothing scheduled yet ended', async () => {
    const { service } = serviceFor({ ...base, status: 'PUBLISHED' }, null);
    const event = await service.getBySlug('e1');
    expect(event.ended).toBe(false);
    expect(event.endedAt).toBeNull();
  });

  it.each([
    ['never published', { status: 'COMPLETED', publishedAt: null }],
    ['paused by an admin', { status: 'COMPLETED', pausedByAdminAt: new Date() }],
    [
      'from a suspended organizer',
      { status: 'COMPLETED', organization: { ...base.organization, status: 'SUSPENDED' } },
    ],
    [
      'from an organizer still pending review',
      { status: 'COMPLETED', organization: { ...base.organization, status: 'PENDING' } },
    ],
    [
      'from a rejected organizer',
      { status: 'COMPLETED', organization: { ...base.organization, status: 'REJECTED' } },
    ],
    ['cancelled', { status: 'CANCELLED' }],
    ['cancelled before it was ever published', { status: 'CANCELLED', publishedAt: null }],
    ['a draft', { status: 'DRAFT', publishedAt: null }],
    ['under review', { status: 'UNDER_REVIEW', publishedAt: null }],
    ['paused', { status: 'PAUSED' }],
    ['sold out (status)', { status: 'SOLD_OUT' }],
    ['archived', { status: 'ARCHIVED' }],
  ])('still answers 404 for an event %s', async (_label, patch) => {
    const { service } = serviceFor({ ...base, ...patch });
    await expect(service.getBySlug('e1')).rejects.toMatchObject({ code: 'EVENT_NOT_PUBLISHED' });
  });

  it.each([
    ['its organizer is suspended', { organization: { ...base.organization, status: 'SUSPENDED' } }],
    ['an admin paused it', { pausedByAdminAt: new Date() }],
    ['it was never published', { publishedAt: null }],
  ])(
    'answers 404 for a PUBLISHED event that is over when %s, before the worker marks it',
    async (_label, patch) => {
      const { service } = serviceFor({ ...base, status: 'PUBLISHED', ...patch });
      await expect(service.getBySlug('e1')).rejects.toMatchObject({
        code: 'EVENT_NOT_PUBLISHED',
      });
    },
  );

  /*
    The gap this closes: the ended rule hid a suspended organizer's PAST events, but an upcoming
    PUBLISHED one was still served (suspension does not unpublish), linked to its organizer and
    shareable. Owner rule (2026-12): it must not stay publicly accessible.
  */
  it.each(['SUSPENDED', 'PENDING', 'REJECTED'])(
    'answers 404 for an UPCOMING published event whose organizer is %s',
    async (status) => {
      const upcoming = {
        id: 's1',
        startsAt: new Date(Date.now() + 86_400_000),
        endsAt: new Date(Date.now() + 90_000_000),
        status: 'SCHEDULED',
        ticketTypes: [],
        showZones: [],
        screen: null,
      };
      const { service } = serviceFor({
        ...base,
        status: 'PUBLISHED',
        sessions: [upcoming],
        organization: { ...base.organization, status },
      });
      await expect(service.getBySlug('e1')).rejects.toMatchObject({
        code: 'EVENT_NOT_PUBLISHED',
      });
    },
  );

  it('keeps showing an upcoming PUBLISHED event as before (the ended rule does not apply)', async () => {
    const upcoming = {
      id: 's1',
      startsAt: new Date(Date.now() + 86_400_000),
      endsAt: new Date(Date.now() + 90_000_000),
      status: 'SCHEDULED',
      ticketTypes: [],
      showZones: [],
      screen: null,
    };
    const { service, findFirst } = serviceFor({
      ...base,
      status: 'PUBLISHED',
      sessions: [upcoming],
    });
    const event = await service.getBySlug('e1');
    expect(event.ended).toBe(false);
    expect(event.sessions).toHaveLength(1);
    expect(findFirst).not.toHaveBeenCalled();
  });
});

describe('PublicEventsService cards carry the venue zone', () => {
  // QA: event cards printed their date in the reader's browser, not at the venue.
  it('selects the venue timezone for the browse listing', async () => {
    const findMany = jest.fn().mockReturnValue([]);
    const prisma = {
      event: { count: jest.fn().mockReturnValue(0), findMany },
      $transaction: jest.fn().mockResolvedValue([0, []]),
    };
    const service = new PublicEventsService(prisma as never, advertised);

    await service.list({ page: 1, pageSize: 10 });

    expect(findMany.mock.calls[0][0].include.venue.select.timezone).toBe(true);
  });

  it('selects it for an organizer’s public page too', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = {
      organization: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'o1', name: 'Org', status: 'APPROVED', createdAt: new Date() }),
      },
      event: { findMany, count: jest.fn().mockResolvedValue(0) },
    };
    const service = new PublicEventsService(prisma as never, advertised);

    await service.organizer('o1');

    expect(findMany.mock.calls[0][0].include.venue.select.timezone).toBe(true);
  });
});

describe('PublicEventsService.list by id', () => {
  function makeService() {
    const count = jest.fn().mockReturnValue(0);
    const findMany = jest.fn().mockReturnValue([]);
    const prisma = {
      event: { count, findMany },
      $transaction: jest.fn().mockResolvedValue([0, []]),
    };
    return { service: new PublicEventsService(prisma as never, advertised), count };
  }

  it('narrows to the ids it was given', async () => {
    const { service, count } = makeService();

    await service.list({ ids: ['a', 'b'], page: 1, pageSize: 10 });

    expect(count.mock.calls[0][0].where.id).toEqual({ in: ['a', 'b'] });
  });

  it('leaves the id clause off entirely when no ids are given', async () => {
    const { service, count } = makeService();

    await service.list({ page: 1, pageSize: 10 });

    expect(count.mock.calls[0][0].where.id).toBeUndefined();
  });

  it('still refuses anything the catalogue would not list anyway', async () => {
    /*
      The point of the filter, and the reason it is safe to expose.

      It exists for the "Continue exploring" rail, which is built from ids the browser
      remembers. That rail used to render its own stored copy of each event, so a show that
      finished last month sat on the homepage for ever, priced and dated as it had been on
      the day somebody looked at it — the owner's screenshot had a card reading 19 September
      against a session the organizer had since moved to the 18th.

      Asking by id fixes that only if asking cannot bypass the rules. So: still PUBLISHED,
      still an EVENT rather than a film, and still required to have a session that has not
      happened yet. An id is a narrowing, never a key to the back door.
    */
    const { service, count } = makeService();

    await service.list({ ids: ['a'], page: 1, pageSize: 10 });

    const where = count.mock.calls[0][0].where;
    expect(where.status).toBe('PUBLISHED');
    expect(where.experienceType).toBe('EVENT');
    expect(where.sessions.some.OR[0].startsAt.gte).toBeInstanceOf(Date);
    expect(where.sessions.some.status).toEqual({ in: ['SCHEDULED', 'PAUSED'] });
  });
});

describe('PublicEventsService.organizer: what decides whether the profile is indexed', () => {
  function serviceFor(status: string, published: number) {
    const count = jest.fn().mockResolvedValue(published);
    const prisma = {
      organization: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'o1', name: 'Org', status, createdAt: new Date() }),
      },
      event: { findMany: jest.fn().mockResolvedValue([]), count },
    };
    return { service: new PublicEventsService(prisma as never, advertised), count };
  }

  it('counts every event that went out to the public, upcoming or over', async () => {
    const { service, count } = serviceFor('APPROVED', 4);
    const org = await service.organizer('o1');
    expect(org.publishedEventCount).toBe(4);
    expect(count.mock.calls[0][0].where).toEqual({
      organizationId: 'o1',
      publishedAt: { not: null },
      status: { in: ['PUBLISHED', 'COMPLETED'] },
    });
  });

  it('serves an APPROVED organizer, marked approved, without exposing the status itself', async () => {
    const { service } = serviceFor('APPROVED', 1);
    const org = await service.organizer('o1');
    expect(org.approved).toBe(true);
    expect(org).not.toHaveProperty('status');
  });
});

/*
  Owner rule (2026-12): "Suspended organizers and their upcoming events must not remain publicly
  accessible or discoverable." The profile answered 200 (noindex) for a suspended organizer, with
  its contact details and its still-published events. Now it is "not found", exactly like an id
  that never existed, so the response does not reveal why.
*/
describe('PublicEventsService.organizer: only an approved organizer has a public profile', () => {
  function serviceFor(status: string | null) {
    const findMany = jest.fn().mockResolvedValue([]);
    const count = jest.fn().mockResolvedValue(3);
    const prisma = {
      organization: {
        findUnique: jest.fn().mockResolvedValue(
          status === null
            ? null
            : {
                id: 'o1',
                name: 'Org',
                status,
                createdAt: new Date(),
                contactEmail: 'box@org.test',
                contactPhone: '+15550100',
              },
        ),
      },
      event: { findMany, count },
    };
    return { service: new PublicEventsService(prisma as never, advertised), findMany, count };
  }

  it.each(['SUSPENDED', 'PENDING', 'REJECTED'])(
    'answers 404 for an organizer who is %s, and reads none of their events',
    async (status) => {
      const { service, findMany, count } = serviceFor(status);
      const err = await service.organizer('o1').catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'NOT_FOUND' });
      expect((err as { getStatus(): number }).getStatus()).toBe(404);
      // Nothing about them is assembled: no events, no contact details.
      expect(findMany).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
    },
  );

  it('answers a suspended organizer exactly like an id that never existed', async () => {
    const suspended = await serviceFor('SUSPENDED')
      .service.organizer('o1')
      .catch((e: { getResponse(): unknown }) => e.getResponse());
    const missing = await serviceFor(null)
      .service.organizer('o1')
      .catch((e: { getResponse(): unknown }) => e.getResponse());
    expect(suspended).toEqual(missing);
  });
});

/*
  Owner rule (2026-12): a suspended organizer's events are not listed, searched, counted in a
  category or put in the sitemap (which is built from this listing). The suspension leaves the
  events PUBLISHED, so the listing has to ask about the organizer itself.
*/
describe('PublicEventsService.list and categories: only approved organizers', () => {
  function makeService() {
    const count = jest.fn().mockReturnValue(0);
    const findMany = jest.fn().mockReturnValue([]);
    const groupBy = jest.fn().mockResolvedValue([]);
    const prisma = {
      event: { count, findMany, groupBy },
      $transaction: jest.fn().mockResolvedValue([0, []]),
    };
    return {
      service: new PublicEventsService(prisma as never, advertised),
      count,
      findMany,
      groupBy,
    };
  }

  it('lists only events whose organizer is APPROVED, for the count and the page alike', async () => {
    const { service, count, findMany } = makeService();
    await service.list({ page: 1, pageSize: 10 } as never);
    expect(count.mock.calls[0][0].where.organization).toEqual({ status: 'APPROVED' });
    expect(findMany.mock.calls[0][0].where.organization).toEqual({ status: 'APPROVED' });
  });

  it('keeps the organizer rule when searching, also by organizer name', async () => {
    const { service, findMany } = makeService();
    await service.list({ page: 1, pageSize: 10, q: 'Aurora' } as never);
    const where = findMany.mock.calls[0][0].where;
    expect(where.organization).toEqual({ status: 'APPROVED' });
    expect(where.OR).toContainEqual({
      organization: { name: { contains: 'Aurora', mode: 'insensitive' } },
    });
  });

  it('keeps the organizer rule for a list by ids (recently viewed, home rails)', async () => {
    const { service, findMany } = makeService();
    await service.list({ page: 1, pageSize: 10, ids: ['e1', 'e2'] } as never);
    const where = findMany.mock.calls[0][0].where;
    expect(where.id).toEqual({ in: ['e1', 'e2'] });
    expect(where.organization).toEqual({ status: 'APPROVED' });
  });

  it('counts categories from approved organizers only', async () => {
    const { service, groupBy } = makeService();
    await service.categoriesWithCounts();
    expect(groupBy.mock.calls[0][0].where.organization).toEqual({ status: 'APPROVED' });
  });
});

/*
  An event that keeps selling while it runs (events/sales-window.ts): its running date stays
  listed and offered while sales are open, with when they close. Every other event is listed
  exactly as before: the running branch matches only events with the setting on.
*/
describe('PublicEventsService and an event that sells while it runs', () => {
  const HOUR = 3_600_000;
  function listService() {
    const count = jest.fn().mockReturnValue(0);
    const findMany = jest.fn().mockReturnValue([]);
    const prisma = {
      event: { count, findMany },
      $transaction: jest.fn().mockResolvedValue([0, []]),
    };
    return { service: new PublicEventsService(prisma as never, advertised), count, findMany };
  }

  it('lists a running date only for an event with the setting on', async () => {
    const { service, count, findMany } = listService();
    await service.list({ page: 1, pageSize: 10 });
    expect(count.mock.calls[0][0].where.sessions.some.OR[1]).toMatchObject({
      startsAt: { lte: expect.any(Date) },
      endsAt: { gt: expect.any(Date) },
      event: { sellDuringEvent: true, experienceType: { not: 'MOVIE' } },
    });
    // The card's date can be the running one.
    expect(findMany.mock.calls[0][0].include.sessions.where.OR[1]).toMatchObject({
      event: { sellDuringEvent: true },
    });
  });

  it('adds no running date when the requested dates start in the future', async () => {
    const { service, count } = listService();
    await service.list({
      dateFrom: new Date(Date.now() + 30 * 24 * HOUR),
      page: 1,
      pageSize: 10,
    });
    expect(count.mock.calls[0][0].where.sessions.some.OR).toHaveLength(1);
  });

  function detailService(event: Record<string, unknown>, sessions: unknown[]) {
    const findUnique = jest.fn().mockResolvedValue({
      id: 'e1',
      slug: 'e1',
      title: 'Gig',
      status: 'PUBLISHED',
      experienceType: 'EVENT',
      isFree: false,
      images: [],
      venue: null,
      organization: { id: 'o1', name: 'Org', cashPaymentsEnabled: false, status: 'APPROVED' },
      sessions,
      ...event,
    });
    return new PublicEventsService(
      {
        event: { findUnique },
        eventSession: { findFirst: jest.fn().mockResolvedValue(null) },
      } as never,
      advertised,
    );
  }
  const session = (id: string, startsInHours: number) => {
    const startsAt = new Date(Date.now() + startsInHours * HOUR);
    return {
      id,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 3 * HOUR),
      status: 'SCHEDULED',
      screenId: null,
      screen: null,
      ticketTypes: [],
      showZones: [],
    };
  };

  it('offers a running date while sales are open, saying it started and when sales close', async () => {
    const service = detailService({ sellDuringEvent: true, sellDuringEventStopMinutes: 30 }, [
      session('running', -1),
      session('later', 24),
    ]);
    const event = await service.getBySlug('e1');
    expect(event.sessions.map((s) => [s.id, s.started])).toEqual([
      ['running', true],
      ['later', false],
    ]);
    const running = event.sessions[0];
    // 3h session that began an hour ago, stopping 30 minutes before its end.
    expect(running.salesCloseAt.getTime()).toBe(running.endsAt.getTime() - 30 * 60_000);
    // A date to come keeps selling into its run too, by the same rule.
    expect(event.sessions[1].salesCloseAt.getTime()).toBe(
      event.sessions[1].endsAt.getTime() - 30 * 60_000,
    );
  });

  it('drops a running date once its sales have closed', async () => {
    const service = detailService({ sellDuringEvent: true, sellDuringEventStopMinutes: 150 }, [
      session('running', -1),
      session('later', 24),
    ]);
    const event = await service.getBySlug('e1');
    expect(event.sessions.map((s) => s.id)).toEqual(['later']);
  });

  describe('availability badges', () => {
    const zoneTicket = (id: string, extra = {}) => ({
      id,
      name: id,
      priceMinor: 1000,
      currency: 'USD',
      maxPerOrder: 6,
      seatZoneId: 'z-' + id,
      salesStartAt: null,
      salesEndAt: null,
      inventory: null,
      ...extra,
    });
    const withZone = (
      t: ReturnType<typeof zoneTicket>,
      capacity: number,
      sold: number,
      held: number,
    ) => ({
      ...session('s1', 24),
      ticketTypes: [t],
      showZones: [{ zoneId: t.seatZoneId, capacity, sold, held }],
    });
    const load = async (event: Record<string, unknown>, sess: unknown) =>
      (await detailService(event, [sess]).getBySlug('e1')).sessions[0];

    it('sends the real number left, never capped at one order (the Play app prints it)', async () => {
      const t = zoneTicket('ga');
      const sess = await load(
        { availabilityDisplay: 'COUNT', fewLeftThreshold: 10 },
        withZone(t, 200, 190, 0),
      );
      expect(sess.ticketTypes[0].available).toBe(10);
      expect(sess.ticketTypes[0].showCount).toBe(true);
      expect(sess.ticketTypes[0].availabilityBadge).toEqual({ kind: 'FEW_LEFT', count: 10 });
      expect(sess.availabilityBadge).toEqual({ kind: 'FEW_LEFT', count: 10 });
    });

    it('hides the badge when the organizer chose none', async () => {
      const t = zoneTicket('ga');
      const sess = await load({ availabilityDisplay: 'NONE' }, withZone(t, 200, 198, 0));
      expect(sess.ticketTypes[0].availabilityBadge).toBeNull();
      expect(sess.ticketTypes[0].available).toBe(2);
      expect(sess.ticketTypes[0].showCount).toBe(false);
    });

    it('20 left with 7 per order: says 20, and no badge above the threshold', async () => {
      const t = { ...zoneTicket('ga'), maxPerOrder: 7 };
      const sess = await load(
        { availabilityDisplay: 'COUNT', fewLeftThreshold: 10 },
        withZone(t, 35, 15, 0),
      );
      expect(sess.ticketTypes[0].available).toBe(20);
      expect(sess.ticketTypes[0].availabilityBadge).toBeNull();
      expect(sess.ticketTypes[0].showCount).toBe(true);
    });

    it('says filling fast from confirmed sales, not from holds', async () => {
      const t = zoneTicket('ga');
      const held = await load({ availabilityDisplay: 'FILLING_FAST' }, withZone(t, 100, 5, 80));
      expect(held.ticketTypes[0].availabilityBadge).toBeNull();
      const sold = await load({ availabilityDisplay: 'FILLING_FAST' }, withZone(t, 100, 75, 0));
      expect(sold.ticketTypes[0].availabilityBadge).toEqual({ kind: 'FILLING_FAST' });
    });

    it('shows nothing for a ticket whose sale has closed, a cancelled date, or sold out', async () => {
      const closed = zoneTicket('c', { salesEndAt: new Date(Date.now() - HOUR) });
      expect(
        (await load({}, withZone(closed, 100, 95, 0))).ticketTypes[0].availabilityBadge,
      ).toBeNull();
      const open = zoneTicket('o');
      const cancelled = { ...withZone(open, 100, 95, 0), status: 'CANCELLED' };
      expect((await load({}, cancelled)).ticketTypes[0].availabilityBadge).toBeNull();
      expect(
        (await load({}, withZone(open, 100, 100, 0))).ticketTypes[0].availabilityBadge,
      ).toBeNull();
    });

    it('uses inventory totals for general tickets, and badges each ticket on its own', async () => {
      const a = {
        ...zoneTicket('a'),
        seatZoneId: null,
        inventory: { quantityTotal: 50, quantitySold: 38, quantityHeld: 0 },
      };
      const b = {
        ...zoneTicket('b'),
        seatZoneId: null,
        inventory: { quantityTotal: 50, quantitySold: 47, quantityHeld: 0 },
      };
      const sess = await load(
        { availabilityDisplay: 'BOTH' },
        { ...session('s1', 24), ticketTypes: [a, b] },
      );
      expect(sess.ticketTypes[0].availabilityBadge).toEqual({ kind: 'FILLING_FAST' });
      expect(sess.ticketTypes[1].availabilityBadge).toEqual({ kind: 'FEW_LEFT', count: 3 });
    });

    it('does not call a whole date "Only 3 left" because one small ticket is nearly gone', async () => {
      const vip = {
        ...zoneTicket('vip'),
        seatZoneId: null,
        inventory: { quantityTotal: 20, quantitySold: 17, quantityHeld: 0 },
      };
      const ga = {
        ...zoneTicket('ga'),
        seatZoneId: null,
        inventory: { quantityTotal: 500, quantitySold: 0, quantityHeld: 0 },
      };
      const sess = await load(
        { availabilityDisplay: 'BOTH' },
        { ...session('s1', 24), ticketTypes: [vip, ga] },
      );
      expect(sess.ticketTypes[0].availabilityBadge).toEqual({ kind: 'FEW_LEFT', count: 3 });
      expect(sess.availabilityBadge).toBeNull();
    });

    it('counts the date from the sum when every ticket is low, and ignores a closed ticket', async () => {
      const a = {
        ...zoneTicket('a'),
        seatZoneId: null,
        inventory: { quantityTotal: 50, quantitySold: 47, quantityHeld: 0 },
      };
      const b = {
        ...zoneTicket('b'),
        seatZoneId: null,
        inventory: { quantityTotal: 50, quantitySold: 46, quantityHeld: 0 },
      };
      const closed = {
        ...{
          ...zoneTicket('c'),
          seatZoneId: null,
          inventory: { quantityTotal: 50, quantitySold: 0, quantityHeld: 0 },
        },
        salesEndAt: new Date(Date.now() - HOUR),
      };
      const sess = await load(
        { availabilityDisplay: 'COUNT' },
        { ...session('s1', 24), ticketTypes: [a, b, closed] },
      );
      expect(sess.availabilityBadge).toEqual({ kind: 'FEW_LEFT', count: 7 });
    });
  });
});
