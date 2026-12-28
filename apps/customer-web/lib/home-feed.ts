/*
  The home page's ordering and labelling rules, kept pure so they can be tested without a page.
  None of them changes WHAT is listed - the API decides that - only which listing leads.
*/

import { sessionOnSale } from '@eticketsgo/web-kit';

type Listing = {
  /** Outside production: DEMO sample content or TEST data. Null/absent in production. */
  contentLabel?: 'DEMO' | 'TEST' | null;
  imagePath?: string | null;
  imageVariants?: unknown;
  venue: { country: string };
};

/** Whether the organizer uploaded a picture for this listing. */
export const hasPhoto = (e: Listing) => Boolean(e.imagePath || e.imageVariants);

/** Curated sample content ahead of test data. Always equal in production, where nothing is labelled. */
const isDemo = (e: { contentLabel?: 'DEMO' | 'TEST' | null }) => Number(e.contentLabel === 'DEMO');

/**
 * Sample (DEMO) content first outside production, then listings with a photo, otherwise the
 * API's order (Array.prototype.sort is stable). TEST data is ranked after DEMO, never hidden.
 * The hero is picked from this order, so it prefers a DEMO event over a TEST one.
 */
export function photosFirst<T extends Listing>(list: readonly T[]): T[] {
  return [...list].sort(
    (a, b) => isDemo(b) - isDemo(a) || Number(hasPhoto(b)) - Number(hasPhoto(a)),
  );
}

/** Sample films first, then films with a poster, otherwise the API's order. */
export function postersFirst<
  T extends { posterUrl: string | null; contentLabel?: 'DEMO' | 'TEST' | null },
>(list: readonly T[]): T[] {
  return [...list].sort(
    (a, b) => isDemo(b) - isDemo(a) || Number(Boolean(b.posterUrl)) - Number(Boolean(a.posterUrl)),
  );
}

/** Whether a listing can be bought right now, from the public event payload. */
export type Buyability = 'BUYABLE' | 'SOLD_OUT' | 'NOT_YET' | 'CLOSED';

type SaleSession = {
  startsAt: string;
  /** When sales close: the start, or later for an event that sells while it runs. */
  salesCloseAt?: string;
  status: string;
  ticketTypes: { available: number; saleState?: 'ON_SALE' | 'NOT_YET' | 'CLOSED' }[];
};

/**
 * Read from `/public/events/:slug`, which carries each ticket type's `available` count and its
 * sales window (`saleState`). The listing endpoint carries neither, which is why the home
 * page asks for the few events it promotes rather than trusting the card.
 *
 * Only sessions still on sale (`salesCloseAt`) and SCHEDULED count (a paused session cannot be
 * bought). An older API without `saleState` is treated as on sale, which is what it meant.
 */
export function buyability(event: { sessions: SaleSession[] }, now: Date = new Date()): Buyability {
  const types = event.sessions
    .filter((s) => s.status === 'SCHEDULED' && sessionOnSale(s, now.getTime()))
    .flatMap((s) => s.ticketTypes);
  const onSale = types.filter((t) => (t.saleState ?? 'ON_SALE') === 'ON_SALE');
  if (onSale.some((t) => t.available > 0)) return 'BUYABLE';
  if (onSale.length > 0) return 'SOLD_OUT';
  if (types.some((t) => t.saleState === 'NOT_YET')) return 'NOT_YET';
  return 'CLOSED';
}

/** How many photo listings the hero tries before stepping down to the compact band. */
export const HERO_CANDIDATES = 6;

/**
 * The featured event: the first listing, in the page's order, that has a photo AND can be
 * bought right now. A hero that says "Book tickets" over a sold-out show is a promise the next
 * page breaks (found on review: "Sold Out Sessions" was the Bengaluru hero).
 *
 * `states` holds what is known so far. An undecided candidate ahead of the first buyable one
 * means "wait" (`pending`), so the page never shows a hero it might have to take back.
 * Nothing buyable among the first HERO_CANDIDATES photos: no hero, and the stage steps down.
 */
export function chooseHero<T extends Listing & { slug: string }>(
  list: readonly T[],
  states: ReadonlyMap<string, Buyability | undefined>,
): { hero: T | null; pending: boolean } {
  for (const e of photosFirst(list).filter(hasPhoto).slice(0, HERO_CANDIDATES)) {
    const state = states.get(e.slug);
    if (state === undefined) return { hero: null, pending: true };
    if (state === 'BUYABLE') return { hero: e, pending: false };
  }
  return { hero: null, pending: false };
}

/** The slugs `chooseHero` may need to know about, in the order it will ask. */
export function heroCandidates<T extends Listing & { slug: string }>(list: readonly T[]): string[] {
  return photosFirst(list)
    .filter(hasPhoto)
    .slice(0, HERO_CANDIDATES)
    .map((e) => e.slug);
}

/**
 * The listings the home page reads in full before drawing them: the hero candidates, then the
 * first nine of the section under the chips. The server reads the same ones for the first paint
 * (`app/[locale]/page.tsx`), so the hero is decided before the page is sent rather than after.
 */
export function homeDetailSlugs<T extends Listing & { slug: string }>(
  list: readonly T[],
): string[] {
  const all = photosFirst(list);
  return [...new Set([...heroCandidates(all), ...all.slice(0, 9).map((e) => e.slug)])];
}

/** What a card shows where the price would be. */
export type PriceSlot = 'price' | 'soldOut' | 'notYet' | 'closed' | 'none';

/**
 * The price only when the event's own payload proves a ticket is on sale. A card whose read
 * has not arrived (or was never made) shows its date and no price: "From Rs 799" over a
 * sold-out show is the misleading price this exists to prevent.
 */
export function priceSlot(state: Buyability | undefined): PriceSlot {
  switch (state) {
    case 'BUYABLE':
      return 'price';
    case 'SOLD_OUT':
      return 'soldOut';
    case 'NOT_YET':
      return 'notYet';
    case 'CLOSED':
      return 'closed';
    default:
      return 'none';
  }
}

/**
 * What the empty front door says when the visitor's place has nothing on.
 *
 * - `cities`: name the cities that DO have something on (with their counts).
 * - `elsewhere`: other places sell, but none we can name; offer the city search.
 * - `nowhere`: nothing is on sale anywhere. Say so plainly and offer no search: a search
 *   that can only lead to another empty page is the dead end this exists to prevent. PROD
 *   once said "Other places have events on sale." with zero public events in the world.
 * - `pending`: the global count has not arrived; claim nothing yet.
 *
 * `anywhereTotal` is the unscoped public listing's own `meta.total`, so "other places sell"
 * is said only when the API says it.
 */
export type EmptyStage = 'cities' | 'elsewhere' | 'nowhere' | 'pending';

export function emptyStage(anywhereTotal: number | undefined, suggestedCities: number): EmptyStage {
  if (anywhereTotal === undefined) return 'pending';
  if (anywhereTotal <= 0) return 'nowhere';
  return suggestedCities > 0 ? 'cities' : 'elsewhere';
}

/** How many featured events the home rail shows. */
export const FEATURED_RAIL_MAX = 8;

/**
 * The Featured rail: events a Super Admin featured (the API already limits them to the featured
 * window, published, still to come and the visitor's place) that can ALSO be bought right now.
 *
 * `states` is what the event pages said (`buyability`). An event whose state is not known yet is
 * left out rather than shown and taken back, and a sold-out, not-yet-on-sale or closed one never
 * appears: a "Featured" label over tickets nobody can buy would be a promise the next page breaks.
 */
export function featuredRail<T extends { slug: string }>(
  list: readonly T[],
  states: ReadonlyMap<string, Buyability | undefined>,
): T[] {
  return list.filter((e) => states.get(e.slug) === 'BUYABLE').slice(0, FEATURED_RAIL_MAX);
}
