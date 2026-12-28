import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { organizerPaymentsGap, stripeConfiguredIn } from '../payments/organizer-payment-readiness';
import {
  EventStatus,
  ExperienceType,
  SessionStatus,
  marketFor,
  venueZone,
  availabilityBadge as availabilityBadgeFor,
  isSessionOnSale,
} from '@eticketsgo/shared-types';
import { AttendanceMode, Prisma } from '@prisma/client';
import type { FeeMode } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import {
  AdvertisedPriceService,
  cardQuoteInputs,
  type AdvertisedEvent,
} from '../pricing/advertised-price.service';
import type { PriceDisplayMode } from '../pricing/price-display';
import { AppException, ErrorCodes } from '../common/errors';
import { availableUnits } from '../inventory/inventory-strategy.interface';
import { countryAliases } from '../common/country';
import { contentLabelFor, contentLabelPolicy } from '../common/content-label';
import { PUBLIC_ORGANIZER, isPublicOrganizer } from '../organizations/public-organizer';
import { SHOW_ZONE_SCREEN_SELECT, showTimezone } from '../spaces/space-owner';
import {
  availableSeatsByTicketType,
  canQueryRaw,
  seatedStockByTicketType,
} from '../inventory/seated-availability';
import {
  hasSessionStarted,
  salesCloseAt,
  sellsDuringEvent,
  sessionRunningOnSaleWhere,
} from './sales-window';
import {
  EVENT_IMAGE_URL_SELECT,
  coverImagePath,
  coverImageVariants,
  eventImageOrder,
  eventImagesView,
} from './event-image';

export interface PublicEventFilters {
  q?: string;
  /**
   * Only events a Super Admin has featured, inside their featured window right now. Every other
   * rule (published, approved organizer, still to come, the visitor's place) applies on top, so a
   * featured event that was unpublished, finished or is outside the visitor's scope is not shown.
   */
  featured?: boolean;
  city?: string;
  /**
   * Restrict to specific events, for a caller that already holds a list of ids.
   *
   * Built for the "Continue exploring" rail, which is assembled from what the customer has
   * looked at. Every other rule in `list` still applies on top of this — an event that has
   * finished, been cancelled or been unpublished does not come back — which is exactly why
   * the rail asks rather than rendering what it remembers.
   */
  ids?: string[];
  /**
   * Scope to one country, in any spelling — `IN` and `India` both work.
   *
   * This is what the storefront applies when nobody has picked a city. Showing a visitor in
   * Hyderabad a comedy night in Idaho is not "more choice", it is noise they have to read
   * past, and it makes a two-market platform look like it has nothing near them. `city`
   * still wins when both are given: the narrower intent is the real one.
   */
  country?: string;
  /**
   * The country OF the chosen city - not the visitor's scope above, which a city overrides.
   * Sent by the storefront from the selection itself, so a city picked by hand in another
   * country is never ANDed with a stale scope. Tells Hyderabad (India) from Hyderabad
   * (Pakistan).
   */
  cityCountry?: string;
  /**
   * The city's state or province, to tell two Springfields apart. Applied only with a city,
   * and a venue that never recorded its region is kept rather than hidden.
   */
  region?: string;
  /**
   * With `country`: leave out this city. The "rest of the country" group under a selected
   * city's own events. Ignored when `city` is given (that already names the one city wanted).
   */
  excludeCity?: string;
  category?: string;
  dateFrom?: Date;
  dateTo?: Date;
  /** Only events whose organizer declared them free. Never inferred from a price. */
  freeOnly?: boolean;
  page: number;
  pageSize: number;
}

/**
 * The artists as the page shows them, whatever the stored JSON holds.
 *
 * Read defensively because a JSON column is only as well-formed as the last thing that wrote
 * it: anything that is not a list of objects with a name is dropped rather than shown as
 * "undefined" to a customer.
 */
function publicArtists(raw: unknown): { name: string; role: string | null; bio: string | null }[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (a): a is Record<string, unknown> =>
        !!a && typeof a === 'object' && typeof (a as Record<string, unknown>).name === 'string',
    )
    .map((a) => ({
      name: String(a.name),
      role: typeof a.role === 'string' && a.role ? a.role : null,
      bio: typeof a.bio === 'string' && a.bio ? a.bio : null,
    }));
}

/**
 * The venue as a CARD shows it.
 *
 * The query also selects `region`, which no card displays - it is there so the advertised
 * price is built from the fee bands that apply at the venue. Returning the row as selected
 * would quietly widen the public response, so the card names its fields.
 */
export function cardVenue(venue: {
  name: string;
  city: string;
  /** Null when the venue has not been asked which country it is in. Never guessed. */
  country: string | null;
  region: string | null;
  timezone: string | null;
}) {
  /*
    One spelling of the country. Venues store what an organizer typed ("India" on one row, "IN"
    on the next), so the storefront was grouping the same market twice. Answered here, in the
    read model, with the market's own name and its code; the stored value is not touched. A
    country that is not a declared market keeps the spelling it was stored with.
  */
  const market = marketFor(venue.country);
  return {
    name: venue.name,
    city: venue.city,
    country: market?.name ?? venue.country,
    countryCode: market?.code ?? null,
    // The state or province, so a card can tell Springfield, IL from Springfield, MO. Optional
    // in the type, so the card fixtures written before it still describe a valid card.
    ...(venue.region ? { region: venue.region } : {}),
    timezone: venueZone(venue.timezone, venue.country),
  };
}

/** Where a ticket type is in its sales window; the same test the booking path applies. */
export function ticketSaleWindow(
  salesStartAt: Date | null,
  salesEndAt: Date | null,
  now: Date = new Date(),
): { saleState: 'ON_SALE' | 'NOT_YET' | 'CLOSED'; salesStartAt: string | null } {
  if (salesEndAt && salesEndAt < now) return { saleState: 'CLOSED', salesStartAt: null };
  if (salesStartAt && salesStartAt > now) {
    return { saleState: 'NOT_YET', salesStartAt: salesStartAt.toISOString() };
  }
  return { saleState: 'ON_SALE', salesStartAt: null };
}

/**
 * Whether the event page may show this event at all.
 *
 * PUBLISHED, as before. And COMPLETED, which the worker sets on a published event once its
 * last date is over, so a past event keeps its page (shown as ended, nothing for sale).
 *
 * An ENDED event is shown only while `endedEventVisible` says so (below). Draft, under review,
 * cancelled, paused, sold-out and archived events stay hidden, as before.
 *
 * There is no "private" or "unlisted" event in the schema (Event has no visibility column): an
 * event is public exactly when it is published. If one is ever added, it belongs here and in
 * `endedEventVisible`, and in the browse listing's `where`.
 */
export function publicOrEnded(event: {
  status: string;
  publishedAt?: Date | null;
  pausedByAdminAt?: Date | null;
  organization?: { status?: string | null } | null;
}): boolean {
  if (event.status === EventStatus.PUBLISHED) return true;
  return event.status === EventStatus.COMPLETED && endedEventVisible(event);
}

/**
 * Whether an event whose dates are all over may still be shown, as an ended page.
 *
 * Only one that really went out to the public and was never taken down:
 *  - it was published (`publishedAt` is set; a COMPLETED row the worker reached without a
 *    publish never had a public page, so it does not get one now);
 *  - no admin paused it (an event an admin took down must not come back because its date
 *    passed);
 *  - its organizer is APPROVED. A suspended organizer's past events go (the page links to the
 *    organizer and keeps their name in search results), and so does any organizer not, or no
 *    longer, approved.
 *
 * An upcoming PUBLISHED event is not judged by this: what the page does for it is unchanged.
 */
export function endedEventVisible(event: {
  publishedAt?: Date | null;
  pausedByAdminAt?: Date | null;
  organization?: { status?: string | null } | null;
}): boolean {
  return (
    Boolean(event.publishedAt) &&
    !event.pausedByAdminAt &&
    event.organization?.status === 'APPROVED'
  );
}

const FEATURED_MAX_PAGE_SIZE = 12;
/** Featured events are curated by hand; this only bounds the work if that ever grows. */
const FEATURED_CANDIDATE_CAP = 100;

@Injectable()
export class PublicEventsService {
  constructor(
    private readonly prisma: PrismaService,
    // What a LISTING advertises, per PRICE_DISPLAY_MODE. Returns prices unchanged in the
    // default `itemised` mode without touching the database.
    private readonly advertised: AdvertisedPriceService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async list(rawFilters: PublicEventFilters) {
    // The Featured rail is a handful of cards, never a catalogue.
    const filters = rawFilters.featured
      ? { ...rawFilters, pageSize: Math.min(rawFilters.pageSize, FEATURED_MAX_PAGE_SIZE) }
      : rawFilters;
    const now = new Date();
    let where: Prisma.EventWhereInput = {
      status: EventStatus.PUBLISHED,
      /*
        Only an approved organizer's events. A suspended organizer's events stay PUBLISHED (the
        suspension is a switch, not an unpublish, so reinstating loses nothing) and were still
        listed, searched and put in the sitemap from here. See organizations/public-organizer.ts.
      */
      organization: PUBLIC_ORGANIZER,
      ...(filters.ids ? { id: { in: filters.ids } } : {}),
      // Keep the generic browse events-only; movie experiences surface via /public/movies.
      experienceType: ExperienceType.EVENT,
      // Free-text `q` matches the event title, the organizer name, and the venue
      // name/city (additive: previously title-only). All other filters unchanged.
      ...(filters.q
        ? {
            OR: [
              { title: { contains: filters.q, mode: 'insensitive' } },
              { organization: { name: { contains: filters.q, mode: 'insensitive' } } },
              { venue: { name: { contains: filters.q, mode: 'insensitive' } } },
              { venue: { city: { contains: filters.q, mode: 'insensitive' } } },
            ],
          }
        : {}),
      ...(filters.category ? { category: { equals: filters.category, mode: 'insensitive' } } : {}),
      ...(filters.city
        ? {
            /*
              A city is a place, not a word. "Springfield" is in Illinois and in Missouri, and
              Hyderabad is in India and in Pakistan, so a city sent with ITS OWN country
              (`cityCountry`) and, when known, its state is filtered by them. The visitor's
              scope `country` is still ignored here: a city picked by hand wins over it.

              ── ONLINE EVENTS ─────────────────────────────────────────────────────────
              An online (or hybrid) event is attended from anywhere, so it is listed in every
              city of ITS country: a buyer who chose Meridian saw nothing, because the event's
              venue city ("Online") never equals "Meridian". Only with the city's country
              known, so a US online event never reaches an Indian city or the reverse. Inside
              AND, so the free-text `q` filter's own OR above is not overwritten.
            */
            AND: [
              {
                OR: [
                  {
                    venue: {
                      city: { equals: filters.city, mode: 'insensitive' },
                      ...(filters.cityCountry
                        ? {
                            country: {
                              in: countryAliases(filters.cityCountry),
                              mode: 'insensitive',
                            },
                          }
                        : {}),
                      ...(filters.region
                        ? {
                            OR: [
                              { region: { equals: filters.region, mode: 'insensitive' } },
                              { region: null },
                            ],
                          }
                        : {}),
                    },
                  },
                  ...(filters.cityCountry
                    ? [
                        {
                          attendanceMode: { in: [AttendanceMode.ONLINE, AttendanceMode.HYBRID] },
                          venue: {
                            country: {
                              in: countryAliases(filters.cityCountry),
                              mode: 'insensitive' as const,
                            },
                          },
                        },
                      ]
                    : []),
                ],
              },
            ],
          }
        : filters.country
          ? {
              /*
                Every spelling, because the caller's `IN` has to meet the database's
                `India`. Applied only when no city is given - a city chosen by hand wins over
                the visitor's scope, and ANDing a stale scope with it would empty the page.
              */
              venue: {
                country: { in: countryAliases(filters.country), mode: 'insensitive' },
                ...(filters.excludeCity
                  ? { NOT: { city: { equals: filters.excludeCity, mode: 'insensitive' } } }
                  : {}),
              },
            }
          : {}),
      // Declared, never inferred. `isFree` is a property of the event, not of whether
      // somebody happened to price a ticket type at zero.
      ...(filters.freeOnly ? { isFree: true } : {}),
      ...(filters.featured ? { featuredFrom: { lte: now }, featuredUntil: { gt: now } } : {}),
      /*
        Something still to come.

        Browse used to list every published event regardless of whether any of its sessions
        had happened yet, so last month's show sat in the results looking bookable — and
        with the include above now correctly finding no upcoming session, it would render a
        card with no date at all. An event you cannot attend is not a search result.

        A requested date range narrows this further but can never widen it back into the
        past: `gte` takes whichever of "now" and the requested start is later.

        And still on. A date in the future counts only while it is SCHEDULED or PAUSED — an
        event whose remaining dates were all cancelled stayed listed, with a cancelled date as
        its next show. PAUSED stays in, as the movie catalogue keeps it: "sales are paused" is
        something a customer can act on, and a show that vanished looks like a fault.
      */
      /*
        Or running now and still on sale, for an event that keeps selling while it runs
        (events/sales-window.ts) - only when the requested dates include today.
      */
      sessions: {
        some: {
          status: { in: [SessionStatus.SCHEDULED, SessionStatus.PAUSED] },
          OR: [
            {
              startsAt: {
                gte: filters.dateFrom && filters.dateFrom > now ? filters.dateFrom : now,
                ...(filters.dateTo ? { lte: filters.dateTo } : {}),
              },
            },
            ...((filters.dateFrom && filters.dateFrom > now) ||
            (filters.dateTo && filters.dateTo < now)
              ? []
              : [sessionRunningOnSaleWhere(now)]),
          ],
        },
      },
    };

    /*
      The Featured list only ever shows what a visitor can buy right now: a "Featured" label
      over a sold-out, closed or not-yet-on-sale event would be a promise the next page breaks.
      Decided BEFORE paginating, so such events take no slot and `meta.total` is honest. Judged
      by the event page's own answer (the same stock and sale-window rules), over the handful of
      events a Super Admin has featured. Unpublished, ended and out-of-scope events are already
      out of `where` above.
    */
    if (filters.featured) {
      const candidates = await this.prisma.event.findMany({
        where,
        select: { id: true, slug: true },
        orderBy: { publishedAt: 'desc' },
        take: FEATURED_CANDIDATE_CAP,
      });
      const sellable = await Promise.all(
        candidates.map(async (c) => {
          try {
            const detail = await this.getBySlug(c.slug);
            return (
              !detail.ended &&
              detail.sessions.some(
                (x) =>
                  x.status === SessionStatus.SCHEDULED &&
                  x.ticketTypes.some((t) => t.saleState === 'ON_SALE' && t.available > 0),
              )
            );
          } catch {
            return false;
          }
        }),
      );
      where = {
        AND: [where, { id: { in: candidates.filter((_, i) => sellable[i]).map((c) => c.id) } }],
      };
    }

    /*
      DEMO before TEST, outside production, across the WHOLE result and not just the page.

      Sorting a page after the fact would leave a demo event on page 2 behind a full page of
      test fixtures. When demo organizations are configured, the matching ids are ordered
      first (a thin query, ids only) and the page is cut from that order. With none configured,
      and in production, this block does nothing and the query is exactly what it was.
    */
    const policy = contentLabelPolicy();
    let pageWhere = where;
    let pageOrder: string[] | null = null;
    if (policy.enabled && policy.demoOrganizationIds.size > 0) {
      const all = await this.prisma.event.findMany({
        where,
        select: { id: true, organizationId: true },
        orderBy: { publishedAt: 'desc' },
      });
      const isDemo = (e: { organizationId: string }) =>
        policy.demoOrganizationIds.has(e.organizationId);
      pageOrder = [...all.filter(isDemo), ...all.filter((e) => !isDemo(e))]
        .slice((filters.page - 1) * filters.pageSize, filters.page * filters.pageSize)
        .map((e) => e.id);
      pageWhere = { AND: [where, { id: { in: pageOrder } }] };
    }

    const [total, found] = await this.prisma.$transaction([
      this.prisma.event.count({ where }),
      this.prisma.event.findMany({
        where: pageWhere,
        skip: pageOrder ? 0 : (filters.page - 1) * filters.pageSize,
        take: filters.pageSize,
        orderBy: { publishedAt: 'desc' },
        include: {
          // The zone too, so the card shows the date at the venue rather than in the reader's
          // browser — on QA the cards and the event page disagreed about the same show.
          // `region` is not shown on a card; it is what a state-scoped fee band is matched on,
          // so the advertised price quotes the fee the checkout will charge.
          venue: {
            select: { name: true, city: true, country: true, region: true, timezone: true },
          },
          // The registered address too: a venue with no country or region on file is priced
          // where the checkout prices it, the organizer's address (`saleTaxPlace`).
          organization: { select: { name: true, registeredCountry: true, registeredRegion: true } },
          // The cover's id and hash only. A listing must never drag image bytes out of the database.
          images: { select: EVENT_IMAGE_URL_SELECT, orderBy: eventImageOrder(), take: 1 },
          sessions: {
            /*
              The NEXT session, not the first one ever scheduled.

              Without the `gte` this took the earliest session outright, so a run of shows
              that opened last month advertised its opening night — a date already past —
              as the thing you were about to buy a ticket for, and priced the card from
              that session's ticket types. For a single-session event the two are the same,
              which is why it survived: the bug only appears on exactly the multi-date runs
              that theatres and cinemas exist to sell.
            */
            // The same "still on" rule as the filter above, so the date on the card is one
            // that is actually happening.
            where: {
              // Or running and still on sale, for an event that keeps selling while it runs.
              OR: [{ startsAt: { gte: now } }, sessionRunningOnSaleWhere(now)],
              status: { in: [SessionStatus.SCHEDULED, SessionStatus.PAUSED] },
            },
            orderBy: { startsAt: 'asc' },
            take: 1,
            // A ticket type taken off sale is not the price a customer can buy at.
            include: {
              ticketTypes: { where: { status: 'ACTIVE' }, orderBy: { priceMinor: 'asc' }, take: 1 },
            },
          },
        },
      }),
    ]);

    const order = pageOrder;
    const events = order
      ? [...found].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
      : found;

    const data = await Promise.all(
      events.map(async (e) => {
        const currency = e.sessions[0]?.ticketTypes[0]?.currency ?? 'INR';
        return {
          id: e.id,
          // Null in production. See common/content-label.ts.
          contentLabel: contentLabelFor(e.organizationId, policy),
          title: e.title,
          slug: e.slug,
          category: e.category,
          typeLabel: e.typeLabel ?? null,
          venue: cardVenue(e.venue),
          // So a card says "Online" rather than naming a venue nobody goes to.
          attendanceMode: e.attendanceMode,
          organizer: e.organization.name,
          imagePath: coverImagePath(e.id, e.images),
          imageVariants: coverImageVariants(e.id, e.images),
          nextSessionAt: e.sessions[0]?.startsAt ?? null,
          ...(await this.cardPrice(e, currency)),
          currency,
        };
      }),
    );

    return {
      data,
      meta: {
        page: filters.page,
        pageSize: filters.pageSize,
        total,
        totalPages: Math.ceil(total / filters.pageSize),
      },
    };
  }

  /**
   * Published-event categories with their counts (events-only), for a richer
   * "browse by category" experience. Sorted by count desc, then name asc so the
   * result is deterministic. Reuses a Prisma groupBy (no raw SQL).
   */
  /**
   * A card's "from" price (#785): all-in in an all-in market, failing closed to NO price
   * (`fromPriceMinor: null`, `fromPriceWithheld: true`; the storefront says "See prices").
   * Never throws.
   */
  private async cardPrice(
    e: AdvertisedEvent & {
      feeMode: string;
      venue: { country: string | null; region: string | null };
      sessions: {
        ticketTypes: { priceMinor: number; taxCategory?: string | null }[];
      }[];
    },
    currency: string,
  ): Promise<{
    fromPriceMinor: number | null;
    fromPriceIncludesFees: boolean;
    fromPriceWithheld: boolean;
    priceDisplayMode: PriceDisplayMode;
  }> {
    const ticket = e.sessions[0]?.ticketTypes[0] ?? null;
    // The checkout's own place, seller and ticket facts (saleTaxPlace, ticketTaxCategory).
    const { place, seller, facts } = cardQuoteInputs(e, ticket);
    const price = await this.advertised.listingPrice(
      ticket?.priceMinor ?? null,
      e.feeMode as FeeMode,
      currency,
      place,
      seller,
      facts,
    );
    return {
      fromPriceMinor: price.priceMinor,
      /*
        True only when `fromPriceMinor` includes every mandatory fee.
      */
      fromPriceIncludesFees: price.includesFees,
      /*
        Added in #785 phase 2 (additive): true when a paid ticket has no honest all-in figure.
        `fromPriceMinor` is then null, so an app build that predates these fields shows no price.
      */
      fromPriceWithheld: price.withheld,
      priceDisplayMode: this.advertised.modeFor(currency, place.country),
    };
  }

  async categoriesWithCounts(): Promise<{ category: string; count: number }[]> {
    const rows = await this.prisma.event.groupBy({
      by: ['category'],
      where: {
        status: EventStatus.PUBLISHED,
        experienceType: ExperienceType.EVENT,
        organization: PUBLIC_ORGANIZER,
      },
      _count: { _all: true },
    });
    return rows
      .map((r) => ({ category: r.category, count: r._count._all }))
      .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
  }

  private async paidSalesReady(event: {
    isFree: boolean;
    organizationId: string;
    sessions: { ticketTypes: { priceMinor: number; currency: string | null }[] }[];
  }): Promise<boolean> {
    if (event.isFree || !this.config) return true;
    const stripeConfigured = stripeConfiguredIn((k) => this.config?.get<string>(k));
    const currencies = new Set(
      event.sessions.flatMap((s) =>
        s.ticketTypes.filter((t) => t.priceMinor > 0).map((t) => t.currency),
      ),
    );
    for (const currency of currencies) {
      if (
        await organizerPaymentsGap(this.prisma, stripeConfigured, event.organizationId, currency)
      ) {
        return false;
      }
    }
    return true;
  }

  async getBySlug(slug: string) {
    const event = await this.prisma.event.findUnique({
      where: { slug },
      include: {
        venue: true,
        images: { select: EVENT_IMAGE_URL_SELECT, orderBy: eventImageOrder() },
        organization: {
          select: {
            id: true,
            name: true,
            /*
              Whether this organizer takes cash at the venue, so the checkout can offer it.
              The storefront must not guess: an option shown that the server would refuse is
              a buyer who fills in a form and is turned away at the last step.
            */
            cashPaymentsEnabled: true,
            /*
              Who is running this, beyond a name. The same fields the public organizer page
              already shows, so the event page reveals nothing that page does not: a buyer
              deciding whether to trust a stranger with money should not have to leave the page
              to find out who they are.
            */
            verified: true,
            logoUrl: true,
            description: true,
            website: true,
            instagramUrl: true,
            /*
              The seller's legal identity, shown BEFORE payment (pilot walk 2026-11-07: it
              appeared only on the receipt). Approval requires these, and the receipt already
              prints them, so nothing here is new to the public. Returned only for an
              approved organizer (below).
            */
            status: true,
            legalName: true,
            legalEntityType: true,
            registeredCity: true,
            registeredRegion: true,
            registeredCountry: true,
          },
        },
        sessions: {
          /*
            Only dates that are still on — the same rule as the browse listing and the
            organizer page. This returned every session the event ever had, so the event page
            preselected the first one: on QA "Stand-up comedy" opened on a date already past,
            showed "General ₹450 · 99 left", enabled "Continue to payment", and the quote
            answered 409. A date you cannot attend is not something to offer.
          */
          // Or running and still on sale, for an event that keeps selling while it runs.
          where: {
            OR: [{ startsAt: { gte: new Date() } }, sessionRunningOnSaleWhere(new Date())],
            status: { in: [SessionStatus.SCHEDULED, SessionStatus.PAUSED] },
          },
          orderBy: { startsAt: 'asc' },
          include: {
            /*
              ACTIVE only. The organizer's switch for taking a ticket type off sale was stored
              and never read: the page kept offering it, and checkout kept selling it.
            */
            ticketTypes: {
              where: { status: 'ACTIVE' },
              orderBy: { priceMinor: 'asc' },
              include: { inventory: true },
            },
            showZones: true,
            // Only for the session's zone: a show in a cinema's screen is on the cinema's clock.
            screen: { select: SHOW_ZONE_SCREEN_SELECT },
          },
        },
      },
    });
    /*
      An organizer who is not approved (suspended, pending, rejected) has no public event pages,
      upcoming or over. The ended rule below already said so for a past event; an upcoming one
      was still served, linked to its organizer and could be shared. Answered exactly like an
      unpublished event, so the page does not say why.
    */
    if (!event || !publicOrEnded(event) || !isPublicOrganizer(event.organization.status)) {
      throw new AppException(
        ErrorCodes.EVENT_NOT_PUBLISHED,
        'Event not found or not available.',
        HttpStatus.NOT_FOUND,
      );
    }

    /*
      ── AN EVENT THAT HAS ENDED ───────────────────────────────────────────────────
      The worker moves a published event to COMPLETED once its last date is over, and this
      used to answer 404 for it: every shared link and every search result for last month's
      gig became "Event not found", as if it had never existed. It now answers with the event
      and `ended: true`, so the page can say "This event has ended" and offer nothing to buy.

      A PUBLISHED event whose last date is over but which the worker has not reached yet is
      ended too. `endedAt` is when its last date that was not cancelled finished.
    */
    const completed = event.status === EventStatus.COMPLETED;
    const lastDate =
      completed || event.sessions.length === 0
        ? await this.prisma.eventSession.findFirst({
            where: { eventId: event.id, status: { not: SessionStatus.CANCELLED } },
            orderBy: { endsAt: 'desc' },
            select: { endsAt: true },
          })
        : null;
    const ended = completed || Boolean(lastDate && lastDate.endsAt < new Date());
    // A PUBLISHED event that is over is judged like a COMPLETED one, so the worker's timing
    // never decides whether a suspended organizer's past event is still on show.
    if (ended && !endedEventVisible(event)) {
      throw new AppException(
        ErrorCodes.EVENT_NOT_PUBLISHED,
        'Event not found or not available.',
        HttpStatus.NOT_FOUND,
      );
    }
    // Nothing is offered for an ended event, whatever the sessions query found. A running
    // session of an event that sells while it runs is offered only while its sales are open
    // (the query cannot apply the stop-before-end minutes); every other date is as queried.
    const sessionsNow = new Date();
    const sessions = ended
      ? []
      : event.sessions.filter(
          (s) =>
            !sellsDuringEvent(event) ||
            !hasSessionStarted(s, sessionsNow) ||
            isSessionOnSale(s, event, sessionsNow),
        );
    const seatsFree = canQueryRaw(this.prisma)
      ? await availableSeatsByTicketType(
          this.prisma,
          sessions.filter((x) => x.screenId).flatMap((x) => x.ticketTypes.map((t) => t.id)),
        )
      : new Map<string, number>();
    const seatedStock = canQueryRaw(this.prisma)
      ? await seatedStockByTicketType(
          this.prisma,
          sessions.filter((x) => x.screenId).flatMap((x) => x.ticketTypes.map((t) => t.id)),
        )
      : new Map<string, { capacity: number; sold: number }>();
    const badgeSettings = {
      availabilityDisplay: event.availabilityDisplay,
      fewLeftThreshold: event.fewLeftThreshold,
      fillingFastPercent: event.fillingFastPercent,
    };

    /*
      ── THE ALL-IN PRICE OF EACH TICKET (issue #785) ──────────────────────────────────
      In a market whose prices are shown all-in (the US), each ticket type also carries its
      price with every mandatory fee in it, worked out by the same calculator, bands, fee
      policy and processing rate as the checkout. The storefront shows it as THE price and the
      face price as part of the breakdown. Null in an itemised market (India), where nothing is
      looked up and the page is exactly as before.
    */
    const priceCurrency = sessions.flatMap((x) => x.ticketTypes)[0]?.currency ?? null;
    // The market of the place the checkout prices at: the venue, else the organizer's address.
    const saleCountry = event.venue?.country ?? event.organization.registeredCountry ?? null;
    const priceDisplayMode = this.advertised.modeFor(priceCurrency, saleCountry);
    const allInByType = new Map<string, number | null>(
      await Promise.all(
        sessions
          .flatMap((x) => x.ticketTypes)
          .map(
            async (t) =>
              [
                t.id,
                this.advertised.modeFor(t.currency, saleCountry) === 'all_in'
                  ? await (async () => {
                      // The checkout's own place, seller and ticket facts for this ticket.
                      const q = cardQuoteInputs(
                        { ...event, organizationId: event.organization.id },
                        t,
                      );
                      return this.advertised.allInForTicket(
                        t.priceMinor,
                        event.feeMode as FeeMode,
                        t.currency,
                        q.place,
                        q.seller,
                        q.facts,
                      );
                    })()
                  : null,
              ] as const,
          ),
      ),
    );

    const ticketViewOf = (s: (typeof sessions)[number]) => {
      const sessionSelling =
        s.status === SessionStatus.SCHEDULED && isSessionOnSale(s, event, sessionsNow);
      // What each on-sale ticket really has, for the date's own badge (below).
      const onSaleStock: { available: number; capacity: number; sold: number }[] = [];
      const ticketTypes = s.ticketTypes.map((t) => {
        const freeSeats = seatsFree.get(t.id);
        const zone = t.seatZoneId
          ? s.showZones.find((candidate) => candidate.zoneId === t.seatZoneId)
          : null;
        // Zone capacity is authoritative in ShowZone. TicketInventory remains a reporting
        // mirror and must never decide whether another GA ticket can be sold.
        const seated = seatedStock.get(t.id);
        const stock = zone
          ? {
              available: Math.max(zone.capacity - zone.sold - zone.held, 0),
              capacity: zone.capacity,
              sold: zone.sold,
            }
          : freeSeats !== undefined
            ? // Reserved seating: counted from the seats, so house, closed and hidden seats
              // are never advertised (`availableSeatsByTicketType`).
              { available: freeSeats, capacity: seated?.capacity ?? 0, sold: seated?.sold ?? 0 }
            : t.inventory
              ? {
                  available: availableUnits(
                    t.inventory.quantityTotal,
                    t.inventory.quantitySold,
                    t.inventory.quantityHeld,
                  ),
                  capacity: t.inventory.quantityTotal,
                  sold: t.inventory.quantitySold,
                }
              : { available: 0, capacity: 0, sold: 0 };
        const window = ticketSaleWindow(t.salesStartAt, t.salesEndAt);
        if (window.saleState === 'ON_SALE') onSaleStock.push(stock);
        // Confirmed sales only: `sold` leaves holds out, so abandoned carts cannot inflate it.
        const availabilityBadge = availabilityBadgeFor(
          {
            available: stock.available,
            capacity: stock.capacity,
            sold: stock.sold,
            onSale: window.saleState === 'ON_SALE',
            sessionSelling,
          },
          badgeSettings,
        );
        return {
          id: t.id,
          name: t.name,
          priceMinor: t.priceMinor,
          /** One ticket with every mandatory fee in it; null where prices are itemised. */
          allInPriceMinor: allInByType.get(t.id) ?? null,
          currency: t.currency,
          maxPerOrder: t.maxPerOrder,
          inventoryKind: t.seatZoneId ? ('ZONE' as const) : ('SEAT' as const),
          /*
              Whether this ticket type can be bought right now. The booking path refuses a type
              outside its sales window ("is not currently on sale"), but this payload said
              nothing about the window, so the page offered a closed tier with "10 left" and let
              the buyer pick it, fill in their details and find out at the last step.
            */
          ...window,
          /*
              How many are left right now, the real number (capacity minus sold minus held).
              Never capped at maxPerOrder: the Android app on Play prints this as "N left", and
              a cap made it say "7 left" when 20 were left. The page caps its own stepper.
            */
          available: stock.available,
          /*
              Whether the organizer lets the page say how many are left (COUNT or BOTH, the
              default). NONE and FILLING_FAST hide the number on the web and the next app.
            */
          showCount:
            badgeSettings.availabilityDisplay === 'COUNT' ||
            badgeSettings.availabilityDisplay === 'BOTH',
          availabilityBadge,
        };
      });
      return {
        ticketTypes,
        /*
          The date's badge is worked out from the date's TOTALS across its on-sale tickets, not
          from its scarcest ticket: 3 VIP left beside 500 General must not make the whole date
          read "Only 3 left". Same rule and honesty checks as a ticket, over the sums.
        */
        badge: availabilityBadgeFor(
          {
            available: onSaleStock.reduce((n, x) => n + x.available, 0),
            capacity: onSaleStock.reduce((n, x) => n + x.capacity, 0),
            sold: onSaleStock.reduce((n, x) => n + x.sold, 0),
            onSale: onSaleStock.length > 0,
            sessionSelling,
          },
          badgeSettings,
        ),
      };
    };
    const ticketViews = new Map(sessions.map((s) => [s.id, ticketViewOf(s)] as const));

    return {
      id: event.id,
      contentLabel: contentLabelFor(event.organization.id),
      title: event.title,
      slug: event.slug,
      // The cover for anything that shows one image, and all of them for the page's gallery.
      imagePath: coverImagePath(event.id, event.images),
      imageVariants: coverImageVariants(event.id, event.images),
      images: eventImagesView(event.id, event.images),
      experienceType: event.experienceType,
      category: event.category,
      typeLabel: event.typeLabel ?? null,
      description: event.description,
      refundPolicy: event.refundPolicy,
      feeMode: event.feeMode,
      /*
        'all_in' (a US event): every price on the page leads with the total including every
        mandatory fee (`ticketTypes[].allInPriceMinor`), the breakdown secondary. 'itemised'
        (India): the ticket price, fees itemised at checkout. Additive (#785).
      */
      priceDisplayMode,
      // So the buyer is told "Free" rather than "₹0.00", and the checkout can skip itself.
      isFree: event.isFree,
      attendanceMode: event.attendanceMode,
      venue: event.venue,
      /*
        The zone the event's times are printed in when no session says otherwise: the venue's,
        else the one zone its country has. `venue.timezone` is the stored column and may be
        null; the storefront rendered a null in the reader's own clock, with no zone named.
      */
      timeZone: venueZone(event.venue?.timezone, event.venue?.country),
      organizer: {
        id: event.organization.id,
        name: event.organization.name,
        verified: event.organization.verified,
        logoUrl: event.organization.logoUrl,
        description: event.organization.description,
        website: event.organization.website,
        instagramUrl: event.organization.instagramUrl,
        seller:
          event.organization.status === 'APPROVED' && event.organization.legalName
            ? {
                legalName: event.organization.legalName,
                legalEntityType: event.organization.legalEntityType ?? null,
                city: event.organization.registeredCity ?? null,
                region: event.organization.registeredRegion ?? null,
                country: event.organization.registeredCountry ?? null,
              }
            : null,
      },
      // What a buyer checks before paying. Null when the organizer has not said.
      ageLimit: event.ageLimit,
      termsAndConditions: event.termsAndConditions,
      artists: publicArtists(event.artists),
      // Surfaced on the event rather than nested in `organizer`, because it is a fact about
      // how you can pay for THIS event, not a detail of who is running it.
      cashAccepted: event.organization.cashPaymentsEnabled && !event.isFree,
      /*
        False when paid tickets cannot be paid for yet (a US organizer still finishing Stripe
        payout setup). The storefront then shows paid tickets as not on sale instead of letting
        a buyer reserve seats the payment step will refuse. Free tickets are unaffected.
      */
      paidSalesReady: await this.paidSalesReady(event),
      ended,
      endedAt: ended && lastDate ? lastDate.endsAt : null,
      sessions: sessions.map((s) => ({
        id: s.id,
        startsAt: s.startsAt,
        endsAt: s.endsAt,
        status: s.status,
        /*
          When ticket sales for this session close, and whether it is already running. The
          same rule the booking gate reads, so a page can say "Started at 6:00 PM, tickets on
          sale until 9:00 PM" for an event that keeps selling while it runs.
        */
        salesCloseAt: salesCloseAt(s, event),
        started: hasSessionStarted(s, sessionsNow),
        /*
          The zone THIS session is printed in - the same answer the booking confirmation, the
          ticket and the reminder give (`showTimezone`). A show in a cinema's screen is on the
          cinema's clock even when the event's venue row says otherwise.
        */
        timeZone: showTimezone(s.screen, event.venue),
        /*
          Whether this session sells named seats.

          The buyer needs a different screen for each: a seat map to pick from, or a quantity
          to choose. Sent as a fact about the SESSION rather than left for the client to infer
          from the experience type, because that inference is exactly what used to make a
          seated concert impossible — and because two sessions of the same event can differ,
          one in a seated theatre and one in a standing room.
        */
        seatBased: Boolean(s.screenId),
        /** The most urgent badge among this date's tickets; null shows nothing. */
        availabilityBadge: ticketViews.get(s.id)!.badge,
        ticketTypes: ticketViews.get(s.id)!.ticketTypes,
      })),
    };
  }

  /** Public organizer profile: verification badge + their published events. */
  async organizer(id: string) {
    const org = await this.prisma.organization.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        status: true,
        createdAt: true,
        description: true,
        logoUrl: true,
        coverImageUrl: true,
        website: true,
        contactEmail: true,
        contactPhone: true,
        twitterUrl: true,
        instagramUrl: true,
        facebookUrl: true,
        verified: true,
        // A count only. Who follows an organizer is never part of a public response.
        _count: { select: { followers: true } },
      },
    });
    /*
      Only an approved organizer has a public profile. A suspended one used to answer 200 here
      (kept out of search with noindex), with its contact details and its still-published events;
      the owner's rule is that a suspended organizer must not stay publicly reachable. Pending
      and rejected are treated the same: neither may sell, so neither has anything public to
      show. Answered as "not found", the same as an id that never existed, so the response does
      not reveal the status. See organizations/public-organizer.ts.
    */
    if (!org || !isPublicOrganizer(org.status)) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Organizer not found.', HttpStatus.NOT_FOUND);
    }
    const now = new Date();
    /*
      Every event of theirs that went out to the public, upcoming or over (the list below is
      only the ones still PUBLISHED). Whether the profile is worth indexing is decided from
      this: an established organizer stays findable between seasons, an empty one does not.
    */
    const publishedEventCount = await this.prisma.event.count({
      where: {
        organizationId: id,
        publishedAt: { not: null },
        status: { in: [EventStatus.PUBLISHED, EventStatus.COMPLETED] },
      },
    });
    const events = await this.prisma.event.findMany({
      where: { organizationId: id, status: EventStatus.PUBLISHED },
      orderBy: { publishedAt: 'desc' },
      take: 24,
      include: {
        // With its zone, for the same reason as the browse listing: the card's date is the venue's.
        venue: { select: { name: true, city: true, country: true, region: true, timezone: true } },
        // Where the checkout prices an event whose venue has no country or region on file.
        organization: { select: { registeredCountry: true, registeredRegion: true } },
        images: { select: EVENT_IMAGE_URL_SELECT, orderBy: eventImageOrder(), take: 1 },
        /*
          The same "still on" rule as the browse listing. This took each event's FIRST session
          ever and its cheapest ticket type of any status, so an organizer's page could show a
          date already past or cancelled, and a price taken off sale — found by the review.
        */
        sessions: {
          where: {
            // Or running and still on sale, for an event that keeps selling while it runs.
            OR: [{ startsAt: { gte: now } }, sessionRunningOnSaleWhere(now)],
            status: { in: [SessionStatus.SCHEDULED, SessionStatus.PAUSED] },
          },
          orderBy: { startsAt: 'asc' },
          take: 1,
          include: {
            ticketTypes: { where: { status: 'ACTIVE' }, orderBy: { priceMinor: 'asc' }, take: 1 },
          },
        },
      },
    });
    // Advertised prices resolved before the map, so the organizer page quotes the same
    // number the browse listing does. Two surfaces showing different prices for the same
    // ticket is the exact failure the all-in rules exist to address.
    const advertisedByEvent = new Map(
      await Promise.all(
        events.map(
          async (e) =>
            [
              e.id,
              await this.cardPrice(e, e.sessions[0]?.ticketTypes[0]?.currency ?? 'INR'),
            ] as const,
        ),
      ),
    );

    return {
      id: org.id,
      name: org.name,
      verified: org.verified,
      memberSince: org.createdAt,
      eventCount: events.length,
      /*
        Always true now: a profile that is not approved is not served at all (above). Kept so a
        storefront that reads it (`organizerIndexable`) keeps working unchanged.
      */
      approved: true,
      publishedEventCount,
      followerCount: org._count?.followers ?? 0,
      description: org.description,
      logoUrl: org.logoUrl,
      coverImageUrl: org.coverImageUrl,
      website: org.website,
      contactEmail: org.contactEmail,
      contactPhone: org.contactPhone,
      twitterUrl: org.twitterUrl,
      instagramUrl: org.instagramUrl,
      facebookUrl: org.facebookUrl,
      events: events.map((e) => ({
        id: e.id,
        contentLabel: contentLabelFor(e.organizationId),
        title: e.title,
        slug: e.slug,
        category: e.category,
        typeLabel: e.typeLabel ?? null,
        venue: cardVenue(e.venue),
        organizer: org.name,
        imagePath: coverImagePath(e.id, e.images),
        imageVariants: coverImageVariants(e.id, e.images),
        nextSessionAt: e.sessions[0]?.startsAt ?? null,
        fromPriceMinor: advertisedByEvent.get(e.id)?.fromPriceMinor ?? null,
        fromPriceIncludesFees: advertisedByEvent.get(e.id)?.fromPriceIncludesFees ?? false,
        fromPriceWithheld: advertisedByEvent.get(e.id)?.fromPriceWithheld ?? false,
        currency: e.sessions[0]?.ticketTypes[0]?.currency ?? 'INR',
        // As on the browse listing: whether that price includes every mandatory fee (#785).
        priceDisplayMode:
          advertisedByEvent.get(e.id)?.priceDisplayMode ??
          this.advertised.modeFor(
            e.sessions[0]?.ticketTypes[0]?.currency ?? 'INR',
            e.venue.country,
          ),
      })),
    };
  }
}
