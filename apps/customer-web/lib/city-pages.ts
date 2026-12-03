import { MARKETS, marketFor, type Market } from '@eticketsgo/shared-types';

/**
 * City landing pages: `/events/in/<country>/<city>`, e.g. `/events/in/india/hyderabad`.
 *
 * -- WHAT IS ON THE PAGE ------------------------------------------------------------------
 * Only facts from the public catalogue: the published, upcoming, in-person events in that
 * city, and what can be counted from them (how many, which categories, which venues, the
 * first and last date). No sentence is written about a city that the data does not say.
 *
 * -- WHY THE COUNTRY IS IN THE PATH ----------------------------------------------------
 * Two places can share a name (Hyderabad is in India and in Pakistan), and the public API
 * tells cities apart by country. With the country in the URL a city's address never changes
 * when another city of the same name gets its first event.
 *
 * -- WHAT IS LEFT OUT -------------------------------------------------------------------
 * Online events. The browse listing shows them in every city of their country, which is
 * right for somebody browsing, but "events in Hyderabad" must be events that happen there.
 *
 * Pure functions, so the tests can pin exactly that.
 */

/** A path segment from a place name: lower case, ASCII, words joined by hyphens. */
export function placeSlug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** The market a country segment names (`india`, `united-states`), or null. */
export function marketFromSlug(slug: string): Market | null {
  return MARKETS.find((m) => placeSlug(m.name) === slug) ?? null;
}

/**
 * The city page's path, without a locale, for a city and its country as the API spells
 * them. Null when the country is not one of ours or a name has nothing usable in it.
 */
export function cityPagePath(city: string, country: string | null | undefined): string | null {
  const market = marketFor(country);
  const citySlug = placeSlug(city);
  if (!market || !citySlug) return null;
  return `/events/in/${placeSlug(market.name)}/${citySlug}`;
}

/** The name to print for a city segment nobody spelled for us: `new-delhi` is "New Delhi". */
export function nameFromSlug(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** A segment that could be a city at all. Anything else is a 404, not an empty page. */
export function isCitySlug(slug: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length <= 80;
}

export interface CityEvent {
  slug: string;
  title: string;
  category: string;
  venue: { name: string; city: string; country: string };
  nextSessionAt: string | null;
  attendanceMode?: 'IN_PERSON' | 'ONLINE' | 'HYBRID';
}

/**
 * The events that belong on a city's page: not online, in that city, with a date to come.
 * Soonest first, so the page reads as a calendar.
 */
export function eventsInCity<T extends CityEvent>(events: T[], citySlug: string): T[] {
  return events
    .filter(
      (e) =>
        e.attendanceMode !== 'ONLINE' && placeSlug(e.venue.city) === citySlug && e.nextSessionAt,
    )
    .sort(
      (a, b) =>
        new Date(a.nextSessionAt!).getTime() - new Date(b.nextSessionAt!).getTime() ||
        a.title.localeCompare(b.title),
    );
}

export interface CitySummary {
  count: number;
  /** Categories by how many events they have, then by name. */
  categories: { name: string; count: number }[];
  /** Venue names by how many events they have, then by name. */
  venues: { name: string; count: number }[];
  firstDate: string | null;
  lastDate: string | null;
}

function tally(values: string[]): { name: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const v of values) {
    const name = v.trim();
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** What can be counted from a city's events, and nothing else. */
export function summarizeCity(events: CityEvent[]): CitySummary {
  const dates = events
    .map((e) => e.nextSessionAt)
    .filter((d): d is string => Boolean(d))
    .sort((a, b) => new Date(a).getTime() - new Date(b).getTime());
  return {
    count: events.length,
    categories: tally(events.map((e) => e.category)),
    venues: tally(events.map((e) => e.venue.name)),
    firstDate: dates[0] ?? null,
    lastDate: dates[dates.length - 1] ?? null,
  };
}

/**
 * The city pages with something on, from rows of the public listing: one path per city.
 * This is what the sitemap lists. A city whose page would be empty is never in it.
 */
export function cityPagePaths(events: CityEvent[]): string[] {
  const paths = new Set<string>();
  for (const e of events) {
    if (e.attendanceMode === 'ONLINE' || !e.nextSessionAt) continue;
    const path = cityPagePath(e.venue.city, e.venue.country);
    if (path) paths.add(path);
  }
  return [...paths].sort();
}
