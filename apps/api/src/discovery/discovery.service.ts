import { Inject, Injectable } from '@nestjs/common';
import { EventStatus, ExperienceType } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { PublicMoviesService } from '../movies/movies.service';
import { PublicEventsService } from '../events/public-events.service';
import { RECOMMENDATION_ENGINE, type RecommendationEngine } from '../ai/ai.ports';
import { CacheService } from '../cache/cache.service';
import { demoFirst } from '../common/content-label';
import { placeKey, placeOf, venueInScope, type Place } from './strategies/scope';
import { weekendEventCards } from './strategies/weekend.strategy';
import { sessionMayBeOnSaleWhere } from '../events/sales-window';
import { PUBLIC_ORGANIZER } from '../organizations/public-organizer';

const TRENDING_PAGE_SIZE = 8;
const WEEKEND_PAGE_SIZE = 8;

/** Short TTL: the composed feed is anonymous and safe to serve slightly stale. */
const DISCOVERY_CACHE_TTL_SECONDS = 45;
const DISCOVERY_CACHE_KEY = 'disc:legacy';

/**
 * Where the visitor is browsing. City wins over country, as on every other page.
 *
 * This endpoint took no place at all, and cached ONE answer for everybody. It feeds the top of
 * Explore — Now showing, Trending, This weekend, the category chips — so those were the same
 * worldwide list whether the visitor was in Hyderabad, in the United States, or had picked a
 * city. The owner opened Explore from the United States and saw Indian shows throughout.
 * Every other list on the storefront had been scoped; this one had never been asked.
 *
 * Callers that send nothing (the mobile app today) still get everything, exactly as before.
 */
export type DiscoveryPlace = Place;

/**
 * Composes the unified experience-discovery payload from the existing public
 * services (no duplicated query logic) and runs the trending/now-showing lists
 * through the AI RecommendationEngine port so the extension has a real consumer.
 */
@Injectable()
export class DiscoveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly publicMovies: PublicMoviesService,
    private readonly publicEvents: PublicEventsService,
    @Inject(RECOMMENDATION_ENGINE) private readonly recommender: RecommendationEngine,
    private readonly cache: CacheService,
  ) {}

  async get(place: DiscoveryPlace = {}) {
    // The place is part of the key. With one key for everybody, the first visitor's answer
    // would be served to the next one wherever they were.
    // The city's own country and state are part of it too: Vancouver, Canada and Vancouver,
    // Washington are different answers and must not share one.
    const scope = placeKey(place);
    return this.cache.getOrSet(`${DISCOVERY_CACHE_KEY}:${scope}`, DISCOVERY_CACHE_TTL_SECONDS, () =>
      this.compose(place),
    );
  }

  private async compose(place: DiscoveryPlace) {
    const now = new Date();
    // `list` applies city over country itself, so both can be passed as they are. A city
    // travels with its own country and state, so a same-named city elsewhere is never mixed in.
    const where = placeOf(place);

    const [movies, trending, weekend, categoryRows] = await Promise.all([
      this.publicMovies.list(where),
      this.publicEvents.list({ page: 1, pageSize: TRENDING_PAGE_SIZE, ...where }),
      /*
        Saturday and Sunday on each venue's own clock, as the section feed's "This weekend" is.
        This ran from now to the end of Sunday on the server's UTC clock, so on a Monday "This
        weekend" was the whole week. Read past the cut, so dropping what is already in
        `trendingEvents` still leaves a full list.
      */
      weekendEventCards(
        this.prisma,
        this.publicEvents,
        where,
        now,
        WEEKEND_PAGE_SIZE + TRENDING_PAGE_SIZE,
      ),
      this.prisma.event.findMany({
        where: {
          status: EventStatus.PUBLISHED,
          experienceType: ExperienceType.EVENT,
          // Only an approved organizer's events (organizations/public-organizer.ts).
          organization: PUBLIC_ORGANIZER,
          /*
            Only categories you could actually buy something in, here, now.

            A chip that leads to an empty page reads as "this platform has nothing", which is
            why the home page's chips were fixed to come from real inventory. These came from
            every published event anywhere, including ones whose shows were all over.
          */
          venue: venueInScope(place),
          // Or running and still on sale (events/sales-window.ts).
          sessions: { some: sessionMayBeOnSaleWhere(now) },
        },
        select: { category: true },
        distinct: ['category'],
        orderBy: { category: 'asc' },
      }),
    ]);

    // Real consumers of the AI extension port: rank anonymously (userId=null).
    // With the Noop binding these return the items unchanged.
    const [nowShowing, trendingEvents] = await Promise.all([
      this.recommender.rankExperiences(null, movies),
      this.recommender.rankExperiences(null, trending.data),
    ]);

    return {
      nowShowing: demoFirst(nowShowing),
      trendingEvents: demoFirst(trendingEvents),
      /*
        Never an event already in `trendingEvents`. The apps draw that list first (Android's hero
        and "Coming up", iOS's shelf) and this one under it, so with three events in a city the
        same three were drawn twice on one screen. Fixed here so no app has to be rebuilt.
      */
      thisWeekend: weekend
        .filter((e) => !trending.data.some((t) => t.id === e.id))
        .slice(0, WEEKEND_PAGE_SIZE),
      categories: categoryRows.map((r) => r.category),
    };
  }
}
