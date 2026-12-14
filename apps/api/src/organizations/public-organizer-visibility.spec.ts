import { isPublicOrganizer, PUBLIC_ORGANIZER } from './public-organizer';
import { LocationService } from '../discovery/location.service';
import { VenueSpotlightStrategy } from '../discovery/strategies/venue-spotlight.strategy';
import { DiscoveryService } from '../discovery/discovery.service';
import { fetchEventCards } from '../recommendations/strategies/recommendation-cards';
import { UpcomingAlternativesRecommendationStrategy } from '../recommendations/strategies/upcoming-alternatives.recommendation-strategy';
import { PublicMoviesService } from '../movies/movies.service';
import { ShowsService } from '../shows/shows.service';
import { AddOnsService } from '../commerce/addons.service';
import { BundlesService } from '../commerce/bundles.service';
import { OrganizerFollowService } from '../engagement/organizer-follow.service';
import {
  CampaignDispatchService,
  ORGANIZER_NOT_APPROVED,
} from '../campaigns/campaign-dispatch.service';

/**
 * Suspended organizers are not public, on every surface that lists, searches or recommends.
 *
 * Owner rule (2026-12): "Suspended organizers and their upcoming events must not remain publicly
 * accessible or discoverable. Remove them from search results and sitemaps." A suspension leaves
 * the organizer's events PUBLISHED (it is a switch, reversed by reinstating, and nothing is
 * deleted), so every public read has to ask about the organizer itself. The event listing, event
 * page and organizer page are pinned in events/public-events.service.spec.ts; the booking and
 * payment refusals in bookings/booking-sale-guards.spec.ts and payments/payments.service.spec.ts.
 * This file pins the rest. A PENDING or REJECTED organizer is treated the same: only APPROVED is
 * public, which is the platform's existing rule for who may sell.
 */
const APPROVED_ONLY = { status: 'APPROVED' };
const passThroughCache = {
  getOrSet: jest.fn((_key: string, _ttl: number, load: () => unknown) => load()),
};
const advertisedAsStored = {
  forTicket: jest.fn(async (price: number | null) => price),
  listingPrice: jest.fn(async (price: number | null) => ({
    priceMinor: price,
    includesFees: false,
  })),
  modeFor: () => 'itemised',
} as never;

describe('the public organizer rule', () => {
  it.each([
    ['APPROVED', true],
    ['SUSPENDED', false],
    ['PENDING', false],
    ['REJECTED', false],
    [null, false],
    [undefined, false],
  ])('an organizer %s is public: %s', (status, expected) => {
    expect(isPublicOrganizer(status)).toBe(expected);
  });

  it('is one Prisma filter: approved only', () => {
    expect(PUBLIC_ORGANIZER).toEqual(APPROVED_ONLY);
  });
});

describe('city pickers and city landing pages', () => {
  function setup() {
    const findMany = jest.fn().mockResolvedValue([]);
    const service = new LocationService(
      { venue: { findMany } } as never,
      passThroughCache as never,
    );
    return { service, findMany };
  }

  it('offers only cities where an approved organizer has something on', async () => {
    const { service, findMany } = setup();
    await service.cities();
    const where = findMany.mock.calls[0][0].where;
    expect(where.events.some.organization).toEqual(APPROVED_ONLY);
    // The per-city count is taken over the same events.
    expect(findMany.mock.calls[0][0].select._count.select.events.where.organization).toEqual(
      APPROVED_ONLY,
    );
  });

  it('makes no city page (GET /public/location/known-cities) from a suspended organizer alone', async () => {
    const { service, findMany } = setup();
    await service.knownCities('IN');
    expect(findMany.mock.calls[0][0].where.events.some.organization).toEqual(APPROVED_ONLY);
  });
});

describe('the explore page', () => {
  it('spotlights only venues with an approved organizer event, and counts only those', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const strategy = new VenueSpotlightStrategy({ venue: { findMany } } as never);
    await strategy.discover({ city: 'Bengaluru' } as never);
    const args = findMany.mock.calls[0][0];
    expect(args.where.events.some).toEqual({ status: 'PUBLISHED', organization: APPROVED_ONLY });
    expect(args.select._count.select.events.where).toEqual({
      status: 'PUBLISHED',
      organization: APPROVED_ONLY,
    });
  });

  it('builds the home category chips from approved organizers only', async () => {
    const eventFindMany = jest.fn().mockResolvedValue([]);
    const list = jest.fn().mockResolvedValue({ data: [], meta: {} });
    const service = new DiscoveryService(
      {
        event: { findMany: eventFindMany },
        venue: { findMany: jest.fn().mockResolvedValue([]) },
      } as never,
      { list: jest.fn().mockResolvedValue([]) } as never,
      { list } as never,
      { rankExperiences: jest.fn(async (_user: unknown, items: unknown[]) => items) } as never,
      passThroughCache as never,
    );
    await service.get({ country: 'IN' });
    expect(eventFindMany.mock.calls[0][0].where.organization).toEqual(APPROVED_ONLY);
  });
});

describe('recommendations', () => {
  it('never recommends a suspended organizer event, whatever filter a strategy passes', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    // A strategy filter that names an organization must not be able to widen the base rule.
    await fetchEventCards(
      { event: { findMany } } as never,
      { organization: { status: 'SUSPENDED' } } as never,
    );
    expect(findMany.mock.calls[0][0].where.organization).toEqual(APPROVED_ONLY);
    expect(findMany.mock.calls[0][0].where.status).toBe('PUBLISHED');
  });

  it('upcoming-alternatives asks for approved organizers in every one of its pools', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = {
      event: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'seed',
          category: 'Music',
          organizationId: 'org-1',
          venue: { city: 'Bengaluru', country: 'India' },
        }),
        findMany,
      },
    };
    const strategy = new UpcomingAlternativesRecommendationStrategy(
      prisma as never,
      advertisedAsStored,
    );
    await strategy.recommend({ seedEventId: 'seed', limit: 6, now: new Date() } as never);
    expect(findMany.mock.calls.length).toBeGreaterThanOrEqual(3);
    for (const [args] of findMany.mock.calls) {
      expect(args.where.organization).toEqual(APPROVED_ONLY);
    }
  });
});

describe('the movie catalogue', () => {
  function setup(movie: unknown = null) {
    const prisma = {
      movie: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(movie),
      },
      // The film's rating (reviews/movie-ratings.ts): none yet.
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const service = new PublicMoviesService(
      prisma as never,
      passThroughCache as never,
      advertisedAsStored,
    );
    return { service, prisma };
  }

  it('lists a film only from an approved organizer, with a showing by an approved organizer', async () => {
    const { service, prisma } = setup();
    await service.list({} as never);
    const where = prisma.movie.findMany.mock.calls[0][0].where;
    expect(where.organization).toEqual(APPROVED_ONLY);
    expect(where.events.some.organization).toEqual(APPROVED_ONLY);
  });

  it.each(['SUSPENDED', 'PENDING', 'REJECTED'])(
    'answers 404 for the film page and its showtimes when its organizer is %s',
    async (status) => {
      const film = {
        id: 'm1',
        slug: 'm1',
        status: 'PUBLISHED',
        organization: { status },
        events: [],
      };
      const { service } = setup(film);
      await expect(service.getBySlug('m1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.shows('m1', { limit: 10 } as never)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    },
  );

  it('reads a film page only with the listings of approved organizers', async () => {
    const film = {
      id: 'm1',
      slug: 'm1',
      status: 'PUBLISHED',
      organization: { status: 'APPROVED' },
      events: [],
    };
    const { service, prisma } = setup(film);
    await service.getBySlug('m1');
    const include = prisma.movie.findUnique.mock.calls[0][0].include;
    expect(include.events.where.organization).toEqual(APPROVED_ONLY);
  });
});

describe('the public show and seat pages', () => {
  function setup(status: string) {
    const session = {
      id: 'sess-1',
      startsAt: new Date(Date.now() + 86_400_000),
      endsAt: new Date(Date.now() + 90_000_000),
      status: 'SCHEDULED',
      event: { id: 'ev-1', status: 'PUBLISHED', organization: { status } },
      screen: null,
    };
    const prisma = { eventSession: { findUnique: jest.fn().mockResolvedValue(session) } };
    return new ShowsService(prisma as never, {} as never);
  }

  it.each(['SUSPENDED', 'PENDING', 'REJECTED'])(
    'answers 404 for a show and its seat map when the organizer is %s',
    async (status) => {
      const shows = setup(status);
      await expect(shows.getPublicShowSummary('sess-1')).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(shows.getPublicSeatLayout('sess-1')).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    },
  );
});

describe('public add-ons and bundles', () => {
  it.each([
    ['add-ons', AddOnsService, 'addOn'],
    ['bundles', BundlesService, 'bundle'],
  ] as const)('offers %s only for an approved organizer event', async (_label, Service, model) => {
    const findMany = jest.fn().mockResolvedValue([]);
    const service = new Service({ [model]: { findMany } } as never, {} as never, {} as never);
    await service.publicListForEvent('ev-1');
    expect(findMany.mock.calls[0][0].where.event).toEqual({
      status: 'PUBLISHED',
      organization: APPROVED_ONLY,
    });
  });
});

describe('following an organizer', () => {
  const USER = { id: 'u-1', email: 'u@t.test', roles: [] } as never;

  it.each(['SUSPENDED', 'PENDING', 'REJECTED'])(
    'answers 404 to a new follow of an organizer who is %s, and writes nothing',
    async (status) => {
      const $transaction = jest.fn();
      const prisma = {
        organization: { findUnique: jest.fn().mockResolvedValue({ id: 'org-1', status }) },
        $transaction,
      };
      const follows = new OrganizerFollowService(prisma as never, {} as never);
      await expect(follows.follow(USER, 'org-1', 'PROFILE' as never)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect($transaction).not.toHaveBeenCalled();
    },
  );

  it('keeps the follow row but lists only organizers that are public now', async () => {
    const count = jest.fn().mockResolvedValue(0);
    const findMany = jest.fn().mockResolvedValue([]);
    const deleteMany = jest.fn();
    const prisma = { organizerFollow: { count, findMany, deleteMany } };
    const follows = new OrganizerFollowService(prisma as never, {} as never);
    await follows.list(USER, 1, 20);
    const expected = { userId: 'u-1', organization: APPROVED_ONLY };
    expect(count.mock.calls[0][0].where).toEqual(expected);
    expect(findMany.mock.calls[0][0].where).toEqual(expected);
    // Hidden, never deleted: reinstating the organizer puts it back.
    expect(deleteMany).not.toHaveBeenCalled();
  });
});

describe('marketing campaigns', () => {
  function setup(organizationStatus: string) {
    const campaign = {
      id: 'cmp-1',
      organizationId: 'org-1',
      status: 'SENDING',
      version: 1,
      timezone: 'Asia/Kolkata',
      quietHours: null,
      purpose: 'ORGANIZER_MARKETING',
    };
    const prisma = {
      campaignRecipient: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'rcp-1',
          campaignId: 'cmp-1',
          status: 'QUEUED',
          lastError: null,
          destination: 'fan@example.test',
        }),
        updateMany: jest.fn(),
      },
      campaign: {
        findUnique: jest.fn().mockResolvedValue(campaign),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      campaignEvent: { create: jest.fn().mockResolvedValue({}) },
      organization: {
        findUnique: jest.fn().mockResolvedValue({ status: organizationStatus }),
      },
    };
    const config = {
      get: (key: string) =>
        ({ APP_ENV: 'LOCAL', CAMPAIGNS_ENABLED: 'true', EMAIL_PROVIDER: 'log' })[key],
    };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const transport = { send: jest.fn() };
    const service = new CampaignDispatchService(
      prisma as never,
      config as never,
      audit as never,
      {} as never,
      {} as never,
      {} as never,
      transport as never,
    );
    return { service, prisma, transport, audit };
  }

  it.each(['SUSPENDED', 'PENDING', 'REJECTED'])(
    'stops a sending campaign of an organizer who is %s: paused by the system, nothing sent',
    async (status) => {
      const { service, prisma, transport, audit } = setup(status);
      await expect(service.sendOne('rcp-1')).resolves.toBe('provider_paused');
      expect(transport.send).not.toHaveBeenCalled();
      // Paused, not cancelled or deleted: a person resumes it after a reinstatement.
      expect(prisma.campaign.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'PAUSED', pausedReason: ORGANIZER_NOT_APPROVED }),
        }),
      );
      // The recipient was never claimed for sending.
      expect(prisma.campaignRecipient.updateMany).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'CAMPAIGN_PAUSED_BY_SYSTEM' }),
      );
    },
  );
});
