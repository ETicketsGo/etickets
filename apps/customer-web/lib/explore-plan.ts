/**
 * Which event sections Explore shows, and which events each one holds.
 *
 * ── WHY ────────────────────────────────────────────────────────────────────────────
 * With three events on sale in Hyderabad, Explore showed the same three under "Recently viewed",
 * "Trending events", "This weekend", "Recommended for you", "Most popular" and "Near you in
 * Hyderabad": six sections, one inventory. Every section was filled on its own, from the same
 * short list, so a small place read as a broken page rather than as a short one.
 *
 * ── THE RULES ──────────────────────────────────────────────────────────────────────
 * 1. How many sections a page has follows from how many events are on sale in the place
 *    (`EXPLORE_TIERS`). A handful of events is one list; a full city gets every section.
 * 2. An event appears ONCE per page. Sections are filled in page order and the first section to
 *    show an event claims it; a later section only gets what is left.
 * 3. A section with fewer than its minimum of unclaimed events is not drawn, and the events it
 *    would have held stay unclaimed for the sections after it. Nothing is repeated to fill one.
 * 4. "Upcoming" comes last and takes every event nothing above it showed, so every event on sale
 *    stays on the page (and "See all" leads to the full list beyond its cap).
 *
 * Pure and display-only: what is on sale, and where, is decided by the API.
 */

/** The event sections Explore can draw, as their stable keys. */
export type ExploreSlot =
  'recent' | 'featured' | 'trending' | 'weekend' | 'popular' | 'recommended' | 'upcoming';

export interface ExploreTier {
  /** The tier applies while the place has at most this many events on sale. */
  upTo: number;
  /** The sections drawn, besides "Recently viewed" (always, when there is history). */
  slots: ExploreSlot[];
}

export interface ExploreConfig {
  /** Ascending by `upTo`. The first tier whose `upTo` covers the total applies. */
  tiers: ExploreTier[];
  /** A section is drawn only with at least this many events nothing above it showed. */
  minItems: Record<ExploreSlot, number>;
  /** The most events a section holds. */
  maxItems: Record<ExploreSlot, number>;
}

/*
  The owner's starting point (2026-12): 1-5 events one list, 6-15 a featured lead and the list,
  16-30 adds Trending and This weekend, more than that the whole page. Tune here.
*/
export const EXPLORE_TIERS: ExploreTier[] = [
  { upTo: 5, slots: ['upcoming'] },
  { upTo: 15, slots: ['featured', 'upcoming'] },
  { upTo: 30, slots: ['featured', 'trending', 'weekend', 'upcoming'] },
  {
    upTo: Number.POSITIVE_INFINITY,
    slots: ['featured', 'trending', 'weekend', 'popular', 'recommended', 'upcoming'],
  },
];

export const EXPLORE_CONFIG: ExploreConfig = {
  tiers: EXPLORE_TIERS,
  minItems: {
    // Personal history: one event is still worth getting back to.
    recent: 1,
    featured: 1,
    // A rail of one or two reads as a broken list, not as a selection.
    trending: 3,
    weekend: 3,
    popular: 3,
    recommended: 3,
    upcoming: 1,
  },
  maxItems: {
    recent: 8,
    // One 16:9 feature beside three rows.
    featured: 4,
    trending: 8,
    weekend: 8,
    popular: 8,
    recommended: 8,
    upcoming: 12,
  },
};

/** What the planner needs to know about an event. */
export interface PlannableEvent {
  id: string;
}

export interface ExploreInputs<T extends PlannableEvent> {
  /** Events on sale in the place, as many as the page read. */
  events: readonly T[];
  /** How many events are on sale in the place in all (the listing's total). */
  total: number;
  /** Recently viewed, already current and in scope (`useRecentlyViewed`). */
  recent?: readonly T[];
  /**
   * Candidates for the ranked sections, from the API's section feed. A section the API did not
   * send (no engagement signal, nothing personal) is simply absent.
   */
  candidates?: Partial<Record<'trending' | 'weekend' | 'popular' | 'recommended', readonly T[]>>;
  /** The featured lead, best first. Defaults to `events` in the order given. */
  featured?: readonly T[];
  /** The rest of the list, soonest first. Defaults to `events` in the order given. */
  upcoming?: readonly T[];
}

export interface PlannedSection<T> {
  slot: ExploreSlot;
  items: T[];
}

export interface ExplorePlan<T> {
  /** The tier that applied: the index into `config.tiers`, or -1 with nothing on sale. */
  tier: number;
  sections: PlannedSection<T>[];
}

/** The tier for a total, or -1 when nothing is on sale. */
export function exploreTier(total: number, config: ExploreConfig = EXPLORE_CONFIG): number {
  if (!(total > 0)) return -1;
  const i = config.tiers.findIndex((t) => total <= t.upTo);
  return i === -1 ? config.tiers.length - 1 : i;
}

/** The sections, in page order, each holding only events no section above it showed. */
export function planExplore<T extends PlannableEvent>(
  input: ExploreInputs<T>,
  config: ExploreConfig = EXPLORE_CONFIG,
): ExplorePlan<T> {
  const claimed = new Set<string>();
  const sections: PlannedSection<T>[] = [];

  const take = (slot: ExploreSlot, pool: readonly T[] | undefined) => {
    if (!pool || pool.length === 0) return;
    const seen = new Set<string>();
    const items: T[] = [];
    for (const e of pool) {
      // Each event once: not twice in one section (an API list could repeat it), not again later.
      if (!e || claimed.has(e.id) || seen.has(e.id)) continue;
      seen.add(e.id);
      items.push(e);
      if (items.length >= config.maxItems[slot]) break;
    }
    // Too few to be a section: drawn not at all, and its events stay free for the ones below.
    if (items.length < config.minItems[slot]) return;
    for (const e of items) claimed.add(e.id);
    sections.push({ slot, items });
  };

  // Personal history leads, whatever the inventory. It is the one section not chosen by tier.
  take('recent', input.recent);

  const tier = exploreTier(input.total, config);
  if (tier === -1) return { tier, sections };

  for (const slot of config.tiers[tier].slots) {
    switch (slot) {
      case 'featured':
        take(slot, input.featured ?? input.events);
        break;
      case 'upcoming':
        take(slot, input.upcoming ?? input.events);
        break;
      case 'recent':
        break;
      default:
        take(slot, input.candidates?.[slot]);
    }
  }
  return { tier, sections };
}

/**
 * The featured lead's order: buyable events with a picture first, then buyable ones without, then
 * those that cannot be bought now (sold out, sales closed) last. Stable within each group.
 */
export function featuredOrder<T extends PlannableEvent & { slug: string }>(
  events: readonly T[],
  hasPhoto: (e: T) => boolean,
  state: (slug: string) => string | undefined,
): T[] {
  const rank = (e: T) => {
    const s = state(e.slug);
    const unbuyable = s === 'SOLD_OUT' || s === 'CLOSED' ? 2 : 0;
    return unbuyable + (hasPhoto(e) ? 0 : 1);
  };
  return events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => rank(a.e) - rank(b.e) || a.i - b.i)
    .map(({ e }) => e);
}

/** Soonest first; an event with no next date known goes last. Stable. */
export function soonestFirst<T extends { nextSessionAt: string | null }>(
  events: readonly T[],
): T[] {
  const at = (e: T) => (e.nextSessionAt ? Date.parse(e.nextSessionAt) : Number.POSITIVE_INFINITY);
  return events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => at(a.e) - at(b.e) || a.i - b.i)
    .map(({ e }) => e);
}
