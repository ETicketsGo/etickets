import { marketFor, type Market } from '@eticketsgo/shared-types';
import { CITY_PAGE_COUNTRIES, placeSlug, type CityPageCountryCode } from './city-page-routes';

export { placeSlug } from './city-page-routes';

/**
 * City landing pages: `/events/<country code>/<city>`, e.g. `/events/in/hyderabad`,
 * `/events/us/boise`, `/events/ca/montreal`. The address and its redirects are in
 * `city-page-routes.ts`.
 *
 * -- WHAT IS ON THE PAGE ------------------------------------------------------------------
 * Only facts from the public catalogue: the published, upcoming, in-person events in that
 * city, and what can be counted from them (how many, which categories, which venues, the
 * first and last date). No sentence is written about a city that the data does not say.
 *
 * -- WHICH CITIES HAVE A PAGE, AND WHICH ARE INDEXED --------------------------------------
 * Owner rule (SEO review, 2026-12): "Do not create thousands of empty or thin city pages."
 * See `cityPageVerdict`:
 *  - a city with no venue on the platform (no venue that ever hosted a published, in-person
 *    event; `GET /public/location/known-cities`) has no page: 404;
 *  - a known city with fewer than MIN_INDEXABLE_CITY_EVENTS upcoming events answers 200 but
 *    `noindex, follow`, and is not in the sitemap;
 *  - a known city with at least that many is indexed and in the sitemap.
 * Three is the smallest list that reads as a page about a city rather than a page about one
 * or two events, which already have their own pages.
 *
 * -- WHAT IS LEFT OUT -------------------------------------------------------------------
 * Online events. The browse listing shows them in every city of their country, which is
 * right for somebody browsing, but "events in Hyderabad" must be events that happen there.
 *
 * Pure functions, so the tests can pin exactly that.
 */

/** Below this many upcoming in-person events a city page is `noindex, follow`. */
export const MIN_INDEXABLE_CITY_EVENTS = 3;

export type CityPageVerdict = 'not-found' | 'noindex' | 'index';

/** The rule above. `known`: the city has a venue on the platform. */
export function cityPageVerdict(input: { known: boolean; upcomingCount: number }): CityPageVerdict {
  if (!input.known) return 'not-found';
  return input.upcomingCount >= MIN_INDEXABLE_CITY_EVENTS ? 'index' : 'noindex';
}

/** The market behind a city-page country code (`in` -> India). */
export function marketForCode(code: CityPageCountryCode): Market {
  const market = marketFor(code.toUpperCase());
  if (!market) throw new Error(`No market for city-page country ${code}`);
  return market;
}

/**
 * The city page's path, without a locale, for a city and its country as the API spells
 * them. Null when the country has no city pages or a name has nothing usable in it.
 */
export function cityPagePath(city: string, country: string | null | undefined): string | null {
  const code = marketFor(country)?.code.toLowerCase();
  const citySlug = placeSlug(city);
  if (!code || !citySlug || !CITY_PAGE_COUNTRIES.some((c) => c.code === code)) return null;
  return `/events/${code}/${citySlug}`;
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
 * The city pages worth indexing, from rows of the public listing: one path per city with at
 * least `min` upcoming in-person events. This is what the sitemap lists; a city below the
 * threshold (noindex) or with nothing on is never in it.
 */
export function cityPagePaths(
  events: CityEvent[],
  min: number = MIN_INDEXABLE_CITY_EVENTS,
): string[] {
  const counts = new Map<string, number>();
  for (const e of events) {
    if (e.attendanceMode === 'ONLINE' || !e.nextSessionAt) continue;
    const path = cityPagePath(e.venue.city, e.venue.country);
    if (path) counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, count]) => count >= min)
    .map(([path]) => path)
    .sort();
}
