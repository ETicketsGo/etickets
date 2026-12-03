import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AdvertisedPriceService } from '../../pricing/advertised-price.service';
import { PrismaService } from '../../prisma/prisma.service';
import { countryAliases } from '../../common/country';
import { sameMarket } from '../recommendation.service';
import type {
  PublicEventCardLike,
  RecommendationContext,
  RecommendationStrategy,
} from './recommendation-strategy.interface';
import { buildExcludeSet, fetchEventCards } from './recommendation-cards';

/**
 * What to go to instead: for the page of an event that has ended.
 *
 * Owner rule (SEO review, 2026-12): an ended event's page recommends upcoming events, preferring
 * the same organizer, then the same city, then the same category. Each tier holds only events
 * with a date still to come that is not cancelled, and only in the seed's market (a Boise page
 * never offers a Hyderabad show priced in rupees). An event already picked by a better tier is
 * not repeated. With nothing in any tier the list is empty, and the page leaves the section out.
 */
@Injectable()
export class UpcomingAlternativesRecommendationStrategy implements RecommendationStrategy {
  readonly key = 'upcoming-alternatives';

  constructor(
    private readonly prisma: PrismaService,
    // Threaded so these cards never quote a different price from the listing.
    private readonly advertised: AdvertisedPriceService,
  ) {}

  async recommend(ctx: RecommendationContext): Promise<PublicEventCardLike[]> {
    if (!ctx.seedEventId) return [];
    const seed = await this.prisma.event.findUnique({
      where: { id: ctx.seedEventId },
      select: {
        id: true,
        category: true,
        organizationId: true,
        venue: { select: { city: true, country: true } },
      },
    });
    if (!seed) return [];

    const exclude = buildExcludeSet(ctx);
    const take = ctx.limit + exclude.size;
    const upcoming: Prisma.EventWhereInput = {
      sessions: {
        some: { startsAt: { gte: ctx.now }, status: { in: ['SCHEDULED', 'PAUSED'] } },
      },
    };
    const country = seed.venue?.country ?? null;
    const inCountry: Prisma.EventWhereInput = country
      ? { venue: { country: { in: countryAliases(country), mode: 'insensitive' } } }
      : {};
    const city = seed.venue?.city?.trim();

    const [organizer, sameCity, sameCategory] = await Promise.all([
      fetchEventCards(
        this.prisma,
        { ...upcoming, organizationId: seed.organizationId },
        take,
        this.advertised,
      ),
      city
        ? fetchEventCards(
            this.prisma,
            {
              ...upcoming,
              venue: {
                city: { equals: city, mode: 'insensitive' },
                ...(country
                  ? { country: { in: countryAliases(country), mode: 'insensitive' } }
                  : {}),
              },
            },
            take,
            this.advertised,
          )
        : Promise.resolve([]),
      seed.category
        ? fetchEventCards(
            this.prisma,
            {
              ...upcoming,
              ...inCountry,
              category: { equals: seed.category, mode: 'insensitive' },
            },
            take,
            this.advertised,
          )
        : Promise.resolve([]),
    ]);

    return rankUpcomingAlternatives([organizer, sameCity, sameCategory], {
      exclude,
      limit: ctx.limit,
      seedCountry: country,
    });
  }
}

/**
 * Merge the tiers in order of preference: every card of the first tier before any of the
 * second, and so on. Drops the excluded ids (the ended event itself), repeats, cards outside
 * the seed's market and cards with no upcoming date, then caps at `limit`. Pure.
 */
export function rankUpcomingAlternatives(
  tiers: PublicEventCardLike[][],
  opts: { exclude: Set<string>; limit: number; seedCountry: string | null },
): PublicEventCardLike[] {
  const out: PublicEventCardLike[] = [];
  const seen = new Set<string>();
  for (const tier of tiers) {
    for (const card of tier) {
      if (out.length >= opts.limit) return out;
      if (opts.exclude.has(card.id) || seen.has(card.id)) continue;
      if (!card.nextSessionAt) continue;
      if (!sameMarket(opts.seedCountry, card)) continue;
      seen.add(card.id);
      out.push(card);
    }
  }
  return out;
}
