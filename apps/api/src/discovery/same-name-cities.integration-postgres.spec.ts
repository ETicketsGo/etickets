import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DiscoveryService } from './discovery.service';
import { PublicEventsService } from '../events/public-events.service';
import { PublicMoviesService } from '../movies/movies.service';
import { AdvertisedPriceService } from '../pricing/advertised-price.service';

/**
 * integration-real-postgres - two cities with one name, in two markets.
 *
 * Vancouver is in Canada and in Washington. Every discovery endpoint matched a chosen city by
 * its NAME alone, so with both on sale a customer who picked Vancouver, Canada was shown the
 * American one's events and films too - two markets and two currencies on one screen, and a
 * Stripe USD checkout one tap away from a Canadian customer's home page. The events list had
 * learned the city's own country (`cityCountry`); Home's feed, the Explore sections, the film
 * list and a film's showtimes had not. This pins all of them against a real database.
 *
 * Skips (never fabricates a pass) when no database is reachable.
 */
function loadDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const p of ['../../../.env', '../../../../.env']) {
    try {
      const txt = readFileSync(resolve(__dirname, p), 'utf8');
      const m = txt.match(/^DATABASE_URL=(.*)$/m);
      if (m) return m[1].replace(/^["']|["']$/g, '').trim();
    } catch {
      /* try next */
    }
  }
  return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PrismaClient } = require('@prisma/client');
type Client = InstanceType<typeof PrismaClient>;

describe('integration-real-postgres: same-named cities in two markets', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;

  const suffix = `samecity-${Date.now()}`;
  // A name no other suite or seed uses, so each scope returns only this suite's rows.
  const CITY = `Twinford ${suffix}`;
  let orgId = '';
  const slugs = { ca: '', us: '', filmCa: '', filmUs: '' };
  let movieSlug = '';

  let events: PublicEventsService;
  let movies: PublicMoviesService;
  let discovery: DiscoveryService;

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db!.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - DB unavailable');
      return;
    }

    const org = await db!.organization.create({
      data: { name: `Twin ${suffix}`, slug: `twin-${suffix}`, status: 'APPROVED' },
    });
    orgId = org.id;
    const venueCa = await db!.venue.create({
      data: {
        organizationId: orgId,
        name: `North Hall ${suffix}`,
        city: CITY,
        region: 'BC',
        country: 'Canada',
        timezone: 'America/Vancouver',
      },
    });
    const venueUs = await db!.venue.create({
      data: {
        organizationId: orgId,
        name: `South Hall ${suffix}`,
        city: CITY,
        region: 'WA',
        country: 'US',
        timezone: 'America/Los_Angeles',
      },
    });
    const movie = await db!.movie.create({
      data: {
        organizationId: orgId,
        title: `Twin Film ${suffix}`,
        slug: `twin-film-${suffix}`,
        runtimeMinutes: 120,
        language: 'English',
        genres: ['Drama'],
        status: 'PUBLISHED',
      },
    });
    movieSlug = movie.slug;

    const startsAt = new Date(Date.now() + 7 * 86_400_000);
    const makeEvent = async (
      label: string,
      venueId: string,
      currency: string,
      film?: string,
    ): Promise<string> => {
      const e = await db!.event.create({
        data: {
          organizationId: orgId,
          venueId,
          title: `${label} ${suffix}`,
          slug: `${label.toLowerCase().replace(/\s+/g, '-')}-${suffix}`,
          category: 'Music',
          status: 'PUBLISHED',
          publishedAt: new Date(),
          ...(film ? { experienceType: 'MOVIE', movieId: film } : {}),
        },
      });
      const s = await db!.eventSession.create({
        data: { eventId: e.id, startsAt, endsAt: new Date(startsAt.getTime() + 7_200_000) },
      });
      await db!.ticketType.create({
        data: {
          eventSessionId: s.id,
          name: 'General',
          priceMinor: 2_000,
          currency,
          quantityTotal: 100,
        },
      });
      return e.slug;
    };
    slugs.ca = await makeEvent('Maple Night', venueCa.id, 'CAD');
    slugs.us = await makeEvent('Liberty Night', venueUs.id, 'USD');
    slugs.filmCa = await makeEvent('Film North', venueCa.id, 'CAD', movie.id);
    slugs.filmUs = await makeEvent('Film South', venueUs.id, 'USD', movie.id);

    const passthrough = {
      getOrSet: (_k: string, _t: number, produce: () => Promise<unknown>) => produce(),
    } as never;
    const advertised = new AdvertisedPriceService(
      { feeRule: { findMany: async () => [] } } as never,
      { get: () => undefined } as never,
    );
    events = new PublicEventsService(db as never, advertised);
    movies = new PublicMoviesService(db as never, passthrough, advertised);
    discovery = new DiscoveryService(
      db as never,
      movies,
      events,
      { rankExperiences: async (_u: string | null, items: unknown[]) => items } as never,
      passthrough,
    );
  }, 120_000);

  afterAll(async () => {
    if (!db || !available) return;
    await db.event.deleteMany({ where: { organizationId: orgId } });
    await db.movie.deleteMany({ where: { organizationId: orgId } });
    await db.venue.deleteMany({ where: { organizationId: orgId } });
    await db.organization.deleteMany({ where: { id: orgId } });
    await db.$disconnect();
  }, 120_000);

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      120_000,
    );

  const slugsOf = (cards: { slug: string }[]) => cards.map((c) => c.slug).sort();

  maybe("Home's feed keeps a chosen city to the city's own country", async () => {
    const ca = (await discovery.get({ city: CITY, cityCountry: 'CA' })) as {
      trendingEvents: { slug: string; currency?: string }[];
      nowShowing: { slug: string }[];
    };
    const us = (await discovery.get({ city: CITY, cityCountry: 'US' })) as typeof ca;

    expect(slugsOf(ca.trendingEvents)).toEqual([slugs.ca].sort());
    expect(slugsOf(us.trendingEvents)).toEqual([slugs.us].sort());
    // The film plays in both; each market sees it once, from its own screening.
    expect(ca.nowShowing.map((m) => m.slug)).toEqual([movieSlug]);
  });

  maybe('the same country spelled as a name works too', async () => {
    const home = (await discovery.get({ city: CITY, cityCountry: 'Canada' })) as {
      trendingEvents: { slug: string }[];
    };
    expect(slugsOf(home.trendingEvents)).toEqual([slugs.ca]);
  });

  maybe("the city's state splits two same-named cities as well", async () => {
    const page = await events.list({ city: CITY, region: 'WA', page: 1, pageSize: 20 });
    // Film screenings are listed under Movies, not in the events list.
    expect(slugsOf(page.data)).toEqual([slugs.us]);
  });

  maybe("a film's showtimes stay in the chosen city's country", async () => {
    const ca = await movies.shows(movieSlug, { city: CITY, cityCountry: 'CA', limit: 50 });
    const us = await movies.shows(movieSlug, { city: CITY, cityCountry: 'US', limit: 50 });
    const rows = (r: unknown) =>
      (r as { shows?: { currency: string }[] }).shows ?? (r as { currency: string }[]);
    expect(rows(ca).map((s) => s.currency)).toEqual(['CAD']);
    expect(rows(us).map((s) => s.currency)).toEqual(['USD']);
  });

  maybe('the film list is scoped the same way, and is empty for a third country', async () => {
    expect((await movies.list({ city: CITY, cityCountry: 'US' })).map((m) => m.slug)).toEqual([
      movieSlug,
    ]);
    expect(await movies.list({ city: CITY, cityCountry: 'IN' })).toEqual([]);
  });

  maybe('without the city country, the name alone still finds both (older apps)', async () => {
    const home = (await discovery.get({ city: CITY })) as { trendingEvents: { slug: string }[] };
    expect(slugsOf(home.trendingEvents)).toEqual([slugs.ca, slugs.us].sort());
  });
});
