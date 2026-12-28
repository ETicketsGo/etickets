import type { PublicEventCardLike } from './recommendation-strategy.interface';
import {
  UpcomingAlternativesRecommendationStrategy,
  rankUpcomingAlternatives,
} from './upcoming-alternatives.recommendation-strategy';
import { AdvertisedPriceService } from '../../pricing/advertised-price.service';
import { countryAliases } from '../../common/country';

/**
 * The "coming up instead" list on an ended event's page: same organizer first, then same city,
 * then same category; upcoming only, in the seed's market, never the ended event itself.
 */

const advertised = new AdvertisedPriceService(
  { feeRule: { findMany: async () => [] } } as never,
  { get: () => undefined } as never,
);

const NOW = new Date('2026-12-03T12:00:00.000Z');
const LATER = new Date('2026-12-20T19:00:00.000Z');

const card = (id: string, patch: Partial<PublicEventCardLike> = {}): PublicEventCardLike => ({
  id,
  contentLabel: null,
  title: `Event ${id}`,
  slug: `event-${id}`,
  category: 'Music',
  attendanceMode: 'IN_PERSON',
  typeLabel: null,
  venue: {
    name: 'Hall',
    city: 'Hyderabad',
    country: 'India',
    countryCode: 'IN',
    timezone: 'Asia/Kolkata',
  },
  organizer: 'Org',
  nextSessionAt: LATER,
  fromPriceMinor: 10000,
  currency: 'INR',
  imagePath: null,
  imageVariants: null,
  priceDisplayMode: 'itemised',
  fromPriceIncludesFees: false,
  fromPriceWithheld: false,
  ...patch,
});

const ids = (cards: PublicEventCardLike[]) => cards.map((c) => c.id);

describe('rankUpcomingAlternatives', () => {
  const opts = { exclude: new Set(['seed']), limit: 4, seedCountry: 'India' };

  it('takes the organizer tier first, then city, then category', () => {
    const out = rankUpcomingAlternatives(
      [[card('o1'), card('o2')], [card('c1')], [card('k1'), card('k2')]],
      opts,
    );
    expect(ids(out)).toEqual(['o1', 'o2', 'c1', 'k1']);
  });

  it('never repeats a card a better tier already took, and never offers the ended event', () => {
    const out = rankUpcomingAlternatives(
      [
        [card('seed'), card('a')],
        [card('a'), card('b')],
        [card('b'), card('c')],
      ],
      opts,
    );
    expect(ids(out)).toEqual(['a', 'b', 'c']);
  });

  it('drops a card with no date still to come, and one sold in another market', () => {
    const us = card('us', {
      venue: { name: 'H', city: 'Boise', country: 'US', countryCode: 'US', timezone: null },
      currency: 'USD',
    });
    const out = rankUpcomingAlternatives(
      [[card('past', { nextSessionAt: undefined }), us, card('ok')]],
      opts,
    );
    expect(ids(out)).toEqual(['ok']);
  });

  it('is empty when no tier has anything, so the page leaves the section out', () => {
    expect(rankUpcomingAlternatives([[], [], []], opts)).toEqual([]);
  });
});

describe('UpcomingAlternativesRecommendationStrategy', () => {
  const row = (id: string, organizationId = 'o') => ({
    id,
    organizationId,
    title: id,
    slug: id,
    category: 'Music',
    feeMode: 'CUSTOMER_PAYS',
    attendanceMode: 'IN_PERSON',
    venue: { name: 'Hall', city: 'Hyderabad', country: 'India', region: null, timezone: null },
    organization: { name: 'O' },
    images: [],
    sessions: [{ startsAt: LATER, ticketTypes: [] }],
  });

  it('returns nothing without a seed or for an unknown seed', async () => {
    const prisma = {
      event: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn() },
    };
    const s = new UpcomingAlternativesRecommendationStrategy(prisma as never, advertised);
    expect(await s.recommend({ limit: 4, now: NOW })).toEqual([]);
    expect(await s.recommend({ seedEventId: 'x', limit: 4, now: NOW })).toEqual([]);
    expect(prisma.event.findMany).not.toHaveBeenCalled();
  });

  it('asks for upcoming, still-on events by organizer, then city in its country, then category', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValueOnce([row('seed'), row('o1')])
      .mockResolvedValueOnce([row('c1', 'other')])
      .mockResolvedValueOnce([row('o1'), row('k1', 'other')]);
    const prisma = {
      event: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'seed',
          category: 'Music',
          organizationId: 'o',
          venue: { city: 'Hyderabad', country: 'India' },
        }),
        findMany,
      },
    };
    const s = new UpcomingAlternativesRecommendationStrategy(prisma as never, advertised);
    const out = await s.recommend({ seedEventId: 'seed', limit: 4, now: NOW });

    expect(ids(out)).toEqual(['o1', 'c1', 'k1']);
    const [organizerWhere, cityWhere, categoryWhere] = findMany.mock.calls.map((c) => c[0].where);
    for (const where of [organizerWhere, cityWhere, categoryWhere]) {
      expect(where.status).toBe('PUBLISHED');
      expect(where.sessions).toEqual({
        some: { startsAt: { gte: NOW }, status: { in: ['SCHEDULED', 'PAUSED'] } },
      });
    }
    expect(organizerWhere.organizationId).toBe('o');
    expect(cityWhere.venue.city).toEqual({ equals: 'Hyderabad', mode: 'insensitive' });
    expect(cityWhere.venue.country.in).toEqual(countryAliases('India'));
    expect(categoryWhere.category).toEqual({ equals: 'Music', mode: 'insensitive' });
    expect(categoryWhere.venue.country.in).toEqual(countryAliases('India'));
  });

  it('has its own key, so the page can ask for it by name', () => {
    expect(new UpcomingAlternativesRecommendationStrategy({} as never, advertised).key).toBe(
      'upcoming-alternatives',
    );
  });
});
