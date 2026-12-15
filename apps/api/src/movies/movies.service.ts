import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import {
  EventStatus,
  ExperienceType,
  MovieStatus,
  Role,
  SessionStatus,
} from '@eticketsgo/shared-types';
import type { CreateMovieInput, UpdateMovieInput } from '@eticketsgo/validation';
import { Prisma } from '@prisma/client';
import type { FeeMode } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { countryAliases } from '../common/country';
import { AdvertisedPriceService, cardQuoteInputs } from '../pricing/advertised-price.service';
import type { PriceDisplayMode } from '../pricing/price-display';
import { SaleEligibilityService } from '../pricing/cinema-policy/sale-eligibility.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { CacheService } from '../cache/cache.service';
import { AppException, ErrorCodes } from '../common/errors';
import { availableUnits } from '../inventory/inventory-strategy.interface';
import { movieRatingsFor } from '../reviews/movie-ratings';
import { showTimezone } from '../spaces/space-owner';
import type { RequestUser } from '../common/decorators';
import { contentLabelFor, contentLabelPolicy, demoFirst } from '../common/content-label';
import { PUBLIC_ORGANIZER, isPublicOrganizer } from '../organizations/public-organizer';

const ORGANIZER_ROLES = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER];

/** Short TTL: the public catalogue is anonymous and safe to serve slightly stale. */
const CATALOG_CACHE_TTL_SECONDS = 60;

/** Deterministic-ish unique slug from a title, mirroring EventsService. */
export function slugify(title: string): string {
  return `${title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')}-${randomBytes(3).toString('hex')}`;
}

/**
 * At least one session that can be booked now: SCHEDULED, still to come, on a screen. The
 * events passed are already the film's PUBLISHED listings. Pure, for the tests.
 */
export function hasBookableShow(
  events: { sessions: { status: string; startsAt: Date; screenId: string | null }[] }[],
  now: Date = new Date(),
): boolean {
  return events.some((e) =>
    e.sessions.some((s) => s.status === 'SCHEDULED' && s.screenId !== null && s.startsAt > now),
  );
}

/** Below this many seats remaining, a screening reports LIMITED rather than AVAILABLE. */
const LIMITED_THRESHOLD = 15;

/**
 * Hard ceiling on screenings returned, independent of the requested limit. A popular
 * film across a chain can have hundreds a week and each row costs a seat aggregate;
 * bounding it stops one unauthenticated request becoming an expensive scan.
 */
const MAX_SHOWS = 200;

/**
 * Customer-facing bookability.
 *
 * SALES_PAUSED was added alongside the original three rather than as a separate flag, so a
 * client keeps reading one field to decide whether to show a Book button. A paused show
 * stays in the listing: one that simply vanished looks like a bug to someone who was about
 * to book it, and "sales are paused" is information they can act on.
 */
export type ShowAvailability = 'AVAILABLE' | 'LIMITED' | 'SOLD_OUT' | 'SALES_PAUSED';
export type SeatingType = 'RESERVED' | 'GENERAL_ADMISSION';

/**
 * The calendar date an instant falls on in a named zone, as YYYY-MM-DD.
 *
 * en-CA formats as YYYY-MM-DD, which is the shape every date filter and query param in this
 * codebase already uses. Never `toISOString().slice(0,10)` — that is the UTC date, which is a
 * different day for half the world.
 */
function localDateIn(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(instant);
}

export interface PublicShowDto {
  sessionId: string;
  eventId: string;
  eventSlug: string;
  startsAt: string;
  endsAt: string;
  /**
   * `timezone`: the IANA zone the show is listed in — the same zone as `cinema.timezone` and
   * the ticket's `timezone`. Added so a general-admission show, which has no cinema, still
   * tells a client which clock to print. Additive and nullable: older clients ignore it.
   */
  venue: {
    id: string;
    name: string;
    city: string;
    country: string | null;
    timezone: string | null;
  };
  cinema: { id: string; name: string; brand: string | null; timezone: string } | null;
  /**
   * The show's LOCAL calendar date at the cinema, e.g. "2026-08-09".
   *
   * Grouping a showtime list by day is the one thing every client does with this response,
   * and doing it from the ISO instant groups by the VIEWER's zone: a 00:30 Hyderabad show
   * files under the previous day for anyone west of India. Computed here from the cinema's
   * own zone so every client agrees, and null only for a general-admission session with no
   * cinema attached.
   */
  localDate: string | null;
  screen: { id: string; name: string } | null;
  /** Presentation format from the screen (2D / 3D / IMAX / 4DX). */
  format: string | null;
  /**
   * Language of the screening, read from the FILM because that is where the model holds
   * it. Real cinemas run dubbed and subtitled versions as separate shows; this schema
   * cannot express that, so every screening of a film reports the same language.
   * Grouping by language is supported by the contract and yields one group until
   * EventSession.language exists.
   */
  language: string;
  currency: string;
  fromPriceMinor: number | null;
  /** 'all_in' when `fromPriceMinor` includes every mandatory fee (a US show, issue #785). */
  priceDisplayMode: PriceDisplayMode;
  /** True only when `fromPriceMinor` includes every mandatory fee (#785). */
  fromPriceIncludesFees: boolean;
  /**
   * True when a paid ticket has no honest all-in figure in an all-in market: `fromPriceMinor` is
   * then null and the storefront says "See prices" (#785 phase 2, additive).
   */
  fromPriceWithheld: boolean;
  seatingType: SeatingType;
  availability: ShowAvailability;
  seatsAvailable: number | null;
  seatsTotal: number | null;
}

export interface PublicShowFilters {
  city?: string;
  /** Country scope for when no city is chosen; ignored when one is, as in `list`. */
  country?: string;
  from?: Date;
  to?: Date;
  limit: number;
}

@Injectable()
export class MoviesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
  ) {}

  private async loadOwnedMovie(user: RequestUser, id: string, roles = ORGANIZER_ROLES) {
    const movie = await this.prisma.movie.findUnique({ where: { id } });
    if (!movie)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Movie not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, movie.organizationId, roles);
    return movie;
  }

  async create(user: RequestUser, organizationId: string, input: CreateMovieInput) {
    await this.access.assertMember(user, organizationId, ORGANIZER_ROLES);
    return this.prisma.movie.create({
      data: {
        organizationId,
        title: input.title,
        slug: slugify(input.title),
        synopsis: input.synopsis,
        runtimeMinutes: input.runtimeMinutes,
        certificate: input.certificate,
        language: input.language,
        genres: input.genres,
        releaseDate: input.releaseDate,
        posterUrl: input.posterUrl,
        trailerUrl: input.trailerUrl,
        cast: input.cast,
        director: input.director,
        status: MovieStatus.DRAFT,
      },
    });
  }

  async update(user: RequestUser, id: string, patch: UpdateMovieInput) {
    await this.loadOwnedMovie(user, id);
    return this.prisma.movie.update({ where: { id }, data: patch });
  }

  async setStatus(user: RequestUser, id: string, status: MovieStatus) {
    const movie = await this.loadOwnedMovie(user, id);
    /*
      Publishing puts a film in the public catalogue, so it waits for the organization to be
      approved — the same gate an ordinary event passes through review for.

      Membership was the only check, so the owner of an organization the platform had not yet
      approved (or had suspended) could put its films live the moment it signed up.
      Drafting and archiving stay open: neither shows anybody anything.
    */
    if (status === MovieStatus.PUBLISHED) {
      const org = await this.prisma.organization.findUnique({
        where: { id: movie.organizationId },
        select: { status: true },
      });
      if (org?.status !== 'APPROVED') {
        throw new AppException(
          ErrorCodes.FORBIDDEN,
          'Your organization has not been approved yet, so its films cannot be published.',
          HttpStatus.FORBIDDEN,
          { organizationStatus: org?.status ?? null },
        );
      }
    }
    return this.prisma.movie.update({ where: { id }, data: { status } });
  }

  /*
    With each film's viewer rating, the same figure the storefront shows. Found walking QA: the
    organizer could not see how their own films were rated anywhere in the console, only on the
    public page. One query for the whole library, as on the storefront.
  */
  async listForOrg(user: RequestUser, organizationId: string) {
    await this.access.assertMember(user, organizationId);
    const movies = await this.prisma.movie.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
    });
    const ratings = await movieRatingsFor(
      this.prisma,
      movies.map((m) => m.id),
    );
    return movies.map((m) => ({ ...m, rating: ratings.get(m.id) ?? null }));
  }

  async getForOrg(user: RequestUser, id: string) {
    const movie = await this.loadOwnedMovie(user, id, undefined);
    const rating = (await movieRatingsFor(this.prisma, [movie.id])).get(movie.id) ?? null;
    return { ...movie, rating };
  }

  // ─── Admin (across all organizations) ───

  async adminList(
    status: MovieStatus | undefined,
    q: string | undefined,
    page: number,
    pageSize: number,
  ) {
    const where: Prisma.MovieWhereInput = {
      ...(status ? { status } : {}),
      ...(q ? { title: { contains: q, mode: 'insensitive' } } : {}),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.movie.count({ where }),
      this.prisma.movie.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
        include: { organization: { select: { name: true } } },
      }),
    ]);
    return {
      data: rows.map((m) => ({
        id: m.id,
        title: m.title,
        slug: m.slug,
        language: m.language,
        certificate: m.certificate,
        status: m.status,
        organizationName: m.organization.name,
        createdAt: m.createdAt,
      })),
      meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    };
  }
}

export interface PublicMovieFilters {
  city?: string;
  /** Country scope for when no city is chosen. Ignored when one is — see the events list. */
  country?: string;
  genre?: string;
  q?: string;
}

@Injectable()
export class PublicMoviesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
    // What a LISTING advertises, per PRICE_DISPLAY_MODE. Pass-through by default.
    private readonly advertised: AdvertisedPriceService,
    // The rule checkout refuses a sale by. Optional so a unit test can build the service bare.
    @Optional() private readonly saleEligibility?: SaleEligibilityService,
  ) {}

  /**
   * Which of these shows cannot be bought online right now.
   *
   * Asked of `SaleEligibilityService.sessionStates` - the function checkout and the seat page
   * use - so the film page, the catalogue and the seat page cannot disagree about whether a
   * show is for sale. Closed means NOTHING on the show can be bought; a show with some open
   * ticket types stays listed (the seat page closes the rest). Without the service, nothing is
   * reported closed.
   */
  private async closedSessionIds(sessionIds: string[]): Promise<Set<string>> {
    const closed = new Set<string>();
    if (!this.saleEligibility || sessionIds.length === 0) return closed;
    const answers = await this.saleEligibility.sessionStates({ id: { in: sessionIds } });
    for (const a of answers) {
      const open = a.eligibility.sellable || a.eligibility.sellableTicketTypeIds.length > 0;
      if (!open) closed.add(a.state.sessionId);
    }
    return closed;
  }

  /** PUBLISHED movies as browse cards. */
  async list(filters: PublicMovieFilters) {
    // Filters are part of the anonymous cache key so distinct browse queries
    // (city/genre/text) never collide. Raw values keep case-sensitive matching
    // correct.
    const key = `catalog:movies:${filters.city ?? 'all'}:${filters.country ?? 'all'}:${filters.genre ?? 'all'}:${filters.q ?? 'all'}`;
    return this.cache.getOrSet(key, CATALOG_CACHE_TTL_SECONDS, () => this.query(filters));
  }

  private async query(filters: PublicMovieFilters) {
    /*
      A film is in the catalogue when you can actually buy a ticket for it.

      This used to ask only whether the MOVIE was published, and — when a city was named —
      whether it had any movie-experience event at a venue there. Neither clause looked at
      the event's own status or at whether a single showing was still to come, so the
      catalogue listed films whose run had finished and films whose events were still
      drafts. On QA that was four of seven: a customer taps a poster, lands on a page with
      no showtimes, and concludes the site is broken.

      It was always wrong and it became visible when discovery started filtering by city,
      which is a smaller pool and so a much higher chance of landing on a dead one.

      The predicate is deliberately the same one `LocationService.cities()` uses to decide
      which cities to offer, so the picker and the catalogue cannot disagree about what is
      on sale.
    */
    const bookable: Prisma.EventWhereInput = {
      experienceType: ExperienceType.MOVIE,
      status: EventStatus.PUBLISHED,
      // Sold by an approved organizer: a suspended cinema's showings sell nothing and are not
      // listed (organizations/public-organizer.ts).
      organization: PUBLIC_ORGANIZER,
      sessions: { some: { startsAt: { gte: new Date() } } },
    };

    const where: Prisma.MovieWhereInput = {
      status: MovieStatus.PUBLISHED,
      // The film's own organization too: a suspended organizer's film is not in the catalogue.
      organization: PUBLIC_ORGANIZER,
      ...(filters.q ? { title: { contains: filters.q, mode: 'insensitive' } } : {}),
      ...(filters.genre ? { genres: { has: filters.genre } } : {}),
      events: {
        some: {
          ...bookable,
          // A film is discoverable IN A CITY when one of those bookable showings is at a
          // venue there.
          ...(filters.city
            ? { venue: { city: { equals: filters.city, mode: 'insensitive' } } }
            : filters.country
              ? // The same ranking as the events list: a chosen city beats an inferred
                // country, because ANDing the two turns one bad hint into an empty page.
                { venue: { country: { in: countryAliases(filters.country), mode: 'insensitive' } } }
              : {}),
        },
      },
    };
    const found = await this.prisma.movie.findMany({
      where,
      orderBy: { releaseDate: 'desc' },
      take: 60,
    });
    const movies = await this.withSellableShowing(found, filters);
    // Every card's rating in one query, not one per poster.
    const ratings = await movieRatingsFor(
      this.prisma,
      movies.map((m) => m.id),
    );
    const policy = contentLabelPolicy();
    const cards = movies.map((m) => ({
      id: m.id,
      contentLabel: contentLabelFor(m.organizationId, policy),
      title: m.title,
      slug: m.slug,
      posterUrl: m.posterUrl,
      certificate: m.certificate,
      language: m.language,
      genres: m.genres,
      runtimeMinutes: m.runtimeMinutes,
      rating: ratings.get(m.id) ?? null,
    }));
    // Demo films before test films, outside production; the same order otherwise.
    return demoFirst(cards);
  }

  /**
   * Drops the films whose every showing in scope is closed to online sales.
   *
   * The `bookable` clause above knows the event is published and a showing is still to come; it
   * cannot know that sales for that showing are closed (a Telangana cinema, an unmapped seat
   * class). A visitor in Hyderabad was shown a film, opened it, and met "Online booking is not
   * open". The scope is the one the clause used, so a film open elsewhere is not hidden here.
   */
  private async withSellableShowing<T extends { id: string }>(
    movies: T[],
    filters: PublicMovieFilters,
  ): Promise<T[]> {
    if (!this.saleEligibility || movies.length === 0) return movies;
    const upcoming = await this.prisma.eventSession.findMany({
      where: {
        status: SessionStatus.SCHEDULED,
        startsAt: { gte: new Date() },
        event: {
          movieId: { in: movies.map((m) => m.id) },
          experienceType: ExperienceType.MOVIE,
          status: EventStatus.PUBLISHED,
          organization: PUBLIC_ORGANIZER,
          ...(filters.city
            ? { venue: { city: { equals: filters.city, mode: 'insensitive' as const } } }
            : filters.country
              ? {
                  venue: {
                    country: { in: countryAliases(filters.country), mode: 'insensitive' as const },
                  },
                }
              : {}),
        },
      },
      select: { id: true, event: { select: { movieId: true } } },
    });
    const closed = await this.closedSessionIds(upcoming.map((s) => s.id));
    const sellable = new Set<string>();
    for (const s of upcoming) {
      if (!closed.has(s.id) && s.event.movieId) sellable.add(s.event.movieId);
    }
    return movies.filter((m) => sellable.has(m.id));
  }

  /** PUBLISHED movie detail with its bookable movie shows (empty until PR-3). */
  async getBySlug(slug: string) {
    const movie = await this.prisma.movie.findUnique({
      where: { slug },
      include: {
        organization: { select: { status: true } },
        events: {
          where: {
            experienceType: ExperienceType.MOVIE,
            status: EventStatus.PUBLISHED,
            organization: PUBLIC_ORGANIZER,
          },
          include: {
            sessions: {
              where: { startsAt: { gt: new Date() }, screenId: { not: null } },
              orderBy: { startsAt: 'asc' },
              include: {
                screen: {
                  include: {
                    cinema: { select: { id: true, name: true, brand: true, timezone: true } },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (
      !movie ||
      movie.status !== MovieStatus.PUBLISHED ||
      !isPublicOrganizer(movie.organization?.status)
    ) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Movie not found or not available.',
        HttpStatus.NOT_FOUND,
      );
    }

    // Group each published movie-event's future sessions by cinema.
    const shows: {
      eventId: string;
      slug: string;
      cinemaName: string | null;
      sessions: { id: string; startsAt: Date; screenName: string | null }[];
    }[] = [];
    for (const event of movie.events) {
      const byCinema = new Map<string, (typeof shows)[number]>();
      for (const session of event.sessions) {
        const cinema = session.screen?.cinema;
        const key = cinema?.id ?? 'unknown';
        let group = byCinema.get(key);
        if (!group) {
          group = {
            eventId: event.id,
            slug: event.slug,
            cinemaName: cinema?.name ?? null,
            sessions: [],
          };
          byCinema.set(key, group);
          shows.push(group);
        }
        group.sessions.push({
          id: session.id,
          startsAt: session.startsAt,
          screenName: session.screen?.name ?? null,
        });
      }
    }

    const rating = (await movieRatingsFor(this.prisma, [movie.id])).get(movie.id) ?? null;
    return {
      rating,
      /*
        Whether at least one screening can be booked now: a SCHEDULED session still to come, on
        a screen, of a published listing. `shows` keeps every future session as before (a
        cancelled or paused one included), so the film page asks this instead before it says
        anything about tickets to a search engine.
      */
      bookable: hasBookableShow(movie.events),
      id: movie.id,
      contentLabel: contentLabelFor(movie.organizationId),
      title: movie.title,
      slug: movie.slug,
      posterUrl: movie.posterUrl,
      certificate: movie.certificate,
      language: movie.language,
      genres: movie.genres,
      runtimeMinutes: movie.runtimeMinutes,
      synopsis: movie.synopsis,
      trailerUrl: movie.trailerUrl,
      cast: movie.cast,
      director: movie.director,
      releaseDate: movie.releaseDate,
      shows,
    };
  }

  /**
   * Bookable screenings of a published film, with the commercial data a customer needs
   * to choose one.
   *
   * WHY THIS EXISTS ALONGSIDE getBySlug. getBySlug already returns `shows` grouped by
   * cinema, and that was enough to navigate: it carries the bookable event slug and the
   * session ids. What it does not carry is anything about buying — no price, no
   * currency, no sold-out state, no seating type, no format, and no city (only a cinema
   * name). A showtime picker needs all of those, and a client that has to fetch each
   * session separately to find out whether it is sold out is doing N requests to render
   * one screen.
   *
   * getBySlug is deliberately left alone: it is already deployed and consumed, and
   * widening its response would change a live contract for every existing caller.
   *
   * TIME ZONES. Instants are returned as ISO, and each show also carries `localDate` — its
   * calendar date at the CINEMA, computed from `Cinema.timezone`. Clients group by that
   * rather than slicing the instant, because slicing groups by the viewer's zone and files a
   * 00:30 Hyderabad show under the previous day for anyone west of India.
   */
  async shows(slug: string, filters: PublicShowFilters) {
    const movie = await this.prisma.movie.findUnique({
      where: { slug },
      // Whether its organization is public: a suspended organizer's film page is not served.
      include: { organization: { select: { status: true } } },
    });

    // A DRAFT or ARCHIVED film is indistinguishable from a missing one, so slug-guessing
    // cannot enumerate the unreleased catalogue.
    if (
      !movie ||
      movie.status !== MovieStatus.PUBLISHED ||
      !isPublicOrganizer(movie.organization?.status)
    ) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Movie not found or not available.',
        HttpStatus.NOT_FOUND,
      );
    }

    const limit = Math.min(Math.max(1, filters.limit), MAX_SHOWS);
    // Captured once so the count and the page cannot disagree about what is still future.
    const now = new Date();
    const from = filters.from && filters.from > now ? filters.from : now;

    const where = {
      // PAUSED is included so the show is still listed, marked unbookable. CANCELLED and
      // COMPLETED stay excluded: those are not upcoming screenings a customer can plan
      // around, and listing them would clutter the grid with things that will not happen.
      status: { in: [SessionStatus.SCHEDULED, SessionStatus.PAUSED] },
      startsAt: { gte: from, ...(filters.to ? { lt: filters.to } : {}) },
      event: {
        movieId: movie.id,
        experienceType: ExperienceType.MOVIE,
        status: EventStatus.PUBLISHED,
        organization: PUBLIC_ORGANIZER,
        /*
          Where the visitor is. A film page opened with "United States" chosen asked only for
          a city, so it listed a Boise screening at $250.00 beside a Hyderabad one at Rs 250 -
          two currencies on one page, the second in a market the visitor had not chosen. A chosen
          city still beats an inferred country, as in `list`.
        */
        ...(filters.city
          ? { venue: { city: { equals: filters.city, mode: 'insensitive' as const } } }
          : filters.country
            ? {
                venue: {
                  country: { in: countryAliases(filters.country), mode: 'insensitive' as const },
                },
              }
            : {}),
      },
    };

    const [foundTotal, found] = await this.prisma.$transaction([
      this.prisma.eventSession.count({ where }),
      this.prisma.eventSession.findMany({
        where,
        orderBy: [{ startsAt: 'asc' }],
        take: limit,
        include: {
          // The organizer's registered address: where the checkout prices a show whose venue
          // has no country or region on file (`saleTaxPlace`).
          event: {
            include: {
              venue: true,
              organization: { select: { registeredCountry: true, registeredRegion: true } },
            },
          },
          // The space's venue too: the show's zone is the venue's first (`showTimezone`).
          screen: {
            include: { cinema: true, venue: { select: { timezone: true, country: true } } },
          },
          ticketTypes: {
            where: { status: 'ACTIVE' },
            orderBy: { priceMinor: 'asc' },
            include: { inventory: true },
          },
        },
      }),
    ]);

    // A show that cannot be bought online is not offered: no buy button, no row. Same rule as
    // the catalogue ("listed only if you can buy it"); the Telangana restriction is untouched.
    const closed = await this.closedSessionIds(found.map((s) => s.id));
    const sessions = found.filter((s) => !closed.has(s.id));
    const total = foundTotal - (found.length - sessions.length);

    /**
     * Seat availability in ONE grouped query rather than per row. With a screen-full of
     * ShowSeat rows per session, doing this inside the map would be a query per
     * screening on an unauthenticated endpoint.
     */
    const seatSessionIds = sessions.filter((s) => s.screenId).map((s) => s.id);
    const seatCounts = seatSessionIds.length
      ? await this.prisma.showSeat.groupBy({
          by: ['eventSessionId', 'status'],
          where: { eventSessionId: { in: seatSessionIds } },
          _count: { _all: true },
        })
      : [];

    const availableBySession = new Map<string, number>();
    const totalBySession = new Map<string, number>();
    for (const row of seatCounts) {
      const count = row._count._all;
      totalBySession.set(row.eventSessionId, (totalBySession.get(row.eventSessionId) ?? 0) + count);
      if (row.status === 'AVAILABLE') {
        availableBySession.set(
          row.eventSessionId,
          (availableBySession.get(row.eventSessionId) ?? 0) + count,
        );
      }
    }

    /*
      Advertised prices resolved up front, keyed by session.

      A showtime card and an event card must never quote different numbers for the same
      ticket — two surfaces disagreeing is the exposure the all-in display rules exist to
      address. Precomputed rather than awaited inside the map so the shape of this method
      stays synchronous, and so a listing of thirty showtimes does not become thirty
      sequential awaits.
    */
    const advertisedBySession = new Map(
      await Promise.all(
        sessions.map(async (session) => {
          // The checkout's own place, seller and ticket facts (saleTaxPlace, ticketTaxCategory).
          const q = cardQuoteInputs(session.event, session.ticketTypes[0] ?? null);
          return [
            session.id,
            await this.advertised.listingPrice(
              session.ticketTypes[0]?.priceMinor ?? null,
              session.event.feeMode as FeeMode,
              session.ticketTypes[0]?.currency ?? 'INR',
              q.place,
              q.seller,
              q.facts,
            ),
          ] as const;
        }),
      ),
    );

    const shows: PublicShowDto[] = sessions.map((session) => {
      const reserved = Boolean(session.screenId);
      const cheapest = session.ticketTypes[0] ?? null;
      const seatsAvailable = reserved ? (availableBySession.get(session.id) ?? 0) : null;
      const seatsTotal = reserved ? (totalBySession.get(session.id) ?? 0) : null;
      /*
        The show's zone, the same answer its ticket gives (`showTimezone`: the venue first).
        This used to be the cinema's column, which defaults to Asia/Kolkata, so a Boise cinema
        created without a zone listed its shows on IST. The stored cinema zone is kept only
        when nothing else knows, because `cinema.timezone` is a non-null field clients read.
      */
      const zone =
        showTimezone(session.screen, session.event.venue) ??
        session.screen?.cinema?.timezone ??
        null;

      // General admission has no seat rows; capacity is what the ticket types still hold.
      const remaining = reserved
        ? (seatsAvailable ?? 0)
        : session.ticketTypes.reduce(
            (sum, t) =>
              sum +
              (t.inventory
                ? availableUnits(
                    t.inventory.quantityTotal,
                    t.inventory.quantitySold,
                    t.inventory.quantityHeld,
                  )
                : 0),
            0,
          );

      return {
        sessionId: session.id,
        eventId: session.event.id,
        eventSlug: session.event.slug,
        startsAt: session.startsAt.toISOString(),
        endsAt: session.endsAt.toISOString(),
        venue: {
          id: session.event.venue.id,
          name: session.event.venue.name,
          city: session.event.venue.city,
          country: session.event.venue.country,
          timezone: zone,
        },
        cinema: session.screen?.cinema
          ? {
              id: session.screen.cinema.id,
              name: session.screen.cinema.name,
              brand: session.screen.cinema.brand,
              timezone: zone ?? session.screen.cinema.timezone,
            }
          : null,
        localDate: session.screen?.cinema && zone ? localDateIn(session.startsAt, zone) : null,
        screen: session.screen ? { id: session.screen.id, name: session.screen.name } : null,
        format: session.screen?.screenType ?? null,
        language: movie.language,
        currency: cheapest?.currency ?? 'INR',
        fromPriceMinor: advertisedBySession.get(session.id)?.priceMinor ?? null,
        fromPriceIncludesFees: advertisedBySession.get(session.id)?.includesFees ?? false,
        fromPriceWithheld: advertisedBySession.get(session.id)?.withheld ?? false,
        priceDisplayMode: this.advertised.modeFor(
          cheapest?.currency ?? 'INR',
          session.event.venue.country ?? session.event.organization?.registeredCountry,
        ),
        seatingType: reserved ? ('RESERVED' as const) : ('GENERAL_ADMISSION' as const),
        // Paused outranks seat counts: a closed show should not advertise seats it will
        // not sell. Otherwise, nothing on sale is sold out from a customer's point of
        // view, whatever the cause.
        availability:
          session.status === SessionStatus.PAUSED
            ? ('SALES_PAUSED' as const)
            : !cheapest || remaining <= 0
              ? ('SOLD_OUT' as const)
              : remaining <= LIMITED_THRESHOLD
                ? ('LIMITED' as const)
                : ('AVAILABLE' as const),
        seatsAvailable,
        seatsTotal,
      };
    });

    const rating = (await movieRatingsFor(this.prisma, [movie.id])).get(movie.id) ?? null;
    return {
      movie: {
        rating,
        id: movie.id,
        contentLabel: contentLabelFor(movie.organizationId),
        title: movie.title,
        slug: movie.slug,
        synopsis: movie.synopsis,
        runtimeMinutes: movie.runtimeMinutes,
        certificate: movie.certificate,
        language: movie.language,
        genres: movie.genres,
        releaseDate: movie.releaseDate ? movie.releaseDate.toISOString() : null,
        posterUrl: movie.posterUrl,
        trailerUrl: movie.trailerUrl,
        cast: movie.cast,
        director: movie.director,
      },
      shows,
      /**
       * The distinct values present above, so a client can build filter controls without
       * scanning and de-duplicating the list. `dates` is the UTC date portion — see the
       * timezone note on this method.
       */
      filters: {
        // Venue-local dates, so the date filter offers the days the cinema advertises.
        dates: unique(shows.map((s) => s.localDate).filter((d): d is string => d !== null)),
        cities: unique(shows.map((s) => s.venue.city)),
        formats: unique(shows.map((s) => s.format).filter((f): f is string => Boolean(f))),
        languages: unique(shows.map((s) => s.language)),
      },
      meta: { total, returned: shows.length, limit },
    };
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values)].sort();
}
