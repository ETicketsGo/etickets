import { EventStatus, ExperienceType } from '@eticketsgo/shared-types';
import { Prisma } from '@prisma/client';
import type { FeeMode } from '@eticketsgo/shared-types';
import { contentLabelFor } from '../../common/content-label';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  cardQuoteInputs,
  type AdvertisedPriceService,
} from '../../pricing/advertised-price.service';
import { cardVenue } from '../../events/public-events.service';
import {
  EVENT_IMAGE_URL_SELECT,
  coverImagePath,
  coverImageVariants,
  eventImageOrder,
} from '../../events/event-image';
import type {
  PublicEventCardLike,
  RecommendationContext,
} from './recommendation-strategy.interface';
import { PUBLIC_ORGANIZER } from '../../organizations/public-organizer';
import { sessionMayBeOnSaleWhere } from '../../events/sales-window';

/**
 * Shared read helpers for recommendation strategies. All reads are scoped to
 * PUBLISHED, EVENT-type experiences (movies surface via their own feeds) and
 * map to the exact `PublicEventsService.list` card shape so the output is
 * interchangeable across strategies. Read-only; no writes, no raw SQL.
 */

/** The published-events-only base filter every candidate query starts from. */
const PUBLISHED_EVENTS: Prisma.EventWhereInput = {
  status: EventStatus.PUBLISHED,
  experienceType: ExperienceType.EVENT,
  // Only an approved organizer's events: never recommend a suspended organizer's show.
  organization: PUBLIC_ORGANIZER,
};

/** How many candidates to over-fetch so exclusions never starve the result. */
const CANDIDATE_POOL = 24;

/** Minimal seed-event metadata used to derive content/organizer/venue filters. */
export interface SeedEvent {
  id: string;
  category: string;
  organizationId: string;
  venueId: string;
}

/** Load the seed event's category/organizer/venue, or null if it doesn't exist. */
export async function loadSeedEvent(
  prisma: PrismaService,
  eventId: string,
): Promise<SeedEvent | null> {
  return prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, category: true, organizationId: true, venueId: true },
  });
}

/**
 * Fetch published EVENT cards matching `where`, mapped to the public card shape
 * (identical to `PublicEventsService.list`). Ordered newest-published first for
 * a deterministic baseline that a ranker/port can later reorder.
 */
/**
 * Candidate cards for a recommendation strategy.
 *
 * `advertised` is threaded in rather than omitted because a recommendation carousel sits
 * beside a browse listing on the same page. If one applied the all-in display rule and the
 * other did not, the platform would show two different prices for the same ticket — which
 * is worse than showing the bare price everywhere, and is the exact failure the all-in
 * rules exist to address. It is optional only so the pure-function tests can call this
 * without constructing a Nest provider; every real caller passes it.
 */
export async function fetchEventCards(
  prisma: PrismaService,
  where: Prisma.EventWhereInput,
  take: number = CANDIDATE_POOL,
  advertised?: AdvertisedPriceService,
): Promise<PublicEventCardLike[]> {
  const events = await prisma.event.findMany({
    // The base last, so a strategy's own filter can narrow it but never widen it.
    where: { ...where, ...PUBLISHED_EVENTS },
    take,
    orderBy: { publishedAt: 'desc' },
    include: {
      // The zone as well, so "You might also like" shows each date at its venue, as the
      // browse cards do — QA found these cards in the reader's browser time.
      // `region` is carried for the fee bands the advertised price is built from, not shown.
      venue: { select: { name: true, city: true, country: true, region: true, timezone: true } },
      // The registered address: where the checkout prices an event with no venue country/region.
      organization: { select: { name: true, registeredCountry: true, registeredRegion: true } },
      images: { select: EVENT_IMAGE_URL_SELECT, orderBy: eventImageOrder(), take: 1 },
      /*
        The same "still on" rule as the browse listing and the event page: the next session that
        has not started and is not cancelled, priced from a ticket type that is on sale. This
        took each event's FIRST session ever, so "You might also like" could advertise a date
        already past — found in the QA validation round.
      */
      sessions: {
        where: {
          // Dates to come, plus a running date of an event that keeps selling while it runs,
          // so its card shows that date rather than none (events/sales-window.ts).
          ...sessionMayBeOnSaleWhere(new Date()),
          status: { in: ['SCHEDULED', 'PAUSED'] as ('SCHEDULED' | 'PAUSED')[] },
        },
        orderBy: { startsAt: 'asc' },
        take: 1,
        include: {
          ticketTypes: { where: { status: 'ACTIVE' }, orderBy: { priceMinor: 'asc' }, take: 1 },
        },
      },
    },
  });
  return Promise.all(
    events.map(async (e) => {
      const currency = e.sessions[0]?.ticketTypes[0]?.currency ?? 'INR';
      const ticket = e.sessions[0]?.ticketTypes[0] ?? null;
      const base = ticket?.priceMinor ?? null;
      // The checkout's own place, seller and ticket facts (saleTaxPlace, ticketTaxCategory).
      const quote = cardQuoteInputs(e, ticket);
      // Fails closed to no price (withheld) in an all-in market; never throws (#785).
      const price = advertised
        ? await advertised.listingPrice(
            base,
            e.feeMode as FeeMode,
            currency,
            quote.place,
            quote.seller,
            quote.facts,
          )
        : { priceMinor: base, includesFees: false, withheld: false };
      return {
        id: e.id,
        contentLabel: contentLabelFor(e.organizationId),
        title: e.title,
        slug: e.slug,
        category: e.category,
        typeLabel: e.typeLabel ?? null,
        // The same card venue as the browse list, so a carousel names the country the same way.
        venue: cardVenue(e.venue),
        attendanceMode: e.attendanceMode,
        organizer: e.organization.name,
        imagePath: coverImagePath(e.id, e.images),
        imageVariants: coverImageVariants(e.id, e.images),
        nextSessionAt: e.sessions[0]?.startsAt ?? null,
        fromPriceMinor: price.priceMinor,
        fromPriceIncludesFees: price.includesFees,
        fromPriceWithheld: price.withheld,
        currency,
        // As on the browse listing: whether that price includes every mandatory fee (#785).
        priceDisplayMode: advertised
          ? advertised.modeFor(currency, quote.place.country)
          : ('itemised' as const),
      };
    }),
  );
}

/** The set of event ids a strategy must never return: the seed + explicit excludes. */
export function buildExcludeSet(ctx: RecommendationContext): Set<string> {
  const set = new Set(ctx.excludeEventIds ?? []);
  if (ctx.seedEventId) set.add(ctx.seedEventId);
  return set;
}

/** Drop excluded ids (preserving order) and cap to `limit`. Never mutates input. */
export function excludeAndCap(
  cards: PublicEventCardLike[],
  exclude: Set<string>,
  limit: number,
): PublicEventCardLike[] {
  const out: PublicEventCardLike[] = [];
  for (const card of cards) {
    if (exclude.has(card.id)) continue;
    out.push(card);
    if (out.length >= limit) break;
  }
  return out;
}
