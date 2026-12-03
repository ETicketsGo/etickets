/**
 * The address of a city landing page, and the redirects that keep every other spelling of it
 * pointing there. No imports on purpose: the middleware runs this on every request.
 *
 * -- THE FORMAT ---------------------------------------------------------------------------
 * `/events/<country code>/<city>`, the country as its lower-case ISO 3166-1 alpha-2 code:
 *
 *   /events/in/hyderabad    /events/us/boise    /events/ca/montreal
 *
 * The first version was `/events/in/india/hyderabad`, where "in" was the English word and the
 * country was then spelled out again: two segments saying one thing (owner review, 2026-12).
 * The code keeps the country in the address (Hyderabad is in India and in Pakistan, and the
 * public API tells cities apart by country) in two letters, and reads the same in every
 * language, so the French page is `/fr-CA/events/ca/montreal` rather than a translated slug.
 *
 * Each country is a static folder (`app/[locale]/events/in`, `/us`, `/ca`) that re-exports one
 * shared page. A static segment wins over the event route `/events/[slug]`; that is safe
 * because an event slug always ends in a hyphen and six hex digits, so it is never two letters
 * (apps/api/src/events/event-slug.spec.ts).
 *
 * -- THE REDIRECTS (308, permanent) -------------------------------------------------------
 *  1. The old format: `/events/in/india/hyderabad` -> `/events/in/hyderabad`, and the same for
 *     `united-states` and `canada`. It only ever reached QA, but a link never breaks.
 *  2. Case: `/events/IN/Hyderabad` -> `/events/in/hyderabad`.
 *  3. The city spelled any other way that means the same place: `New_Delhi`, `new%20delhi`,
 *     `Montr%C3%A9al` -> `new-delhi`, `montreal` (the result of `placeSlug`).
 * A trailing slash is removed by Next itself (308) before any of this runs. Anything that
 * still does not name a known city is a 404 on the page.
 */

/** The countries that have city pages: the discovery countries (location.service.ts). */
export const CITY_PAGE_COUNTRIES = [
  { code: 'in', oldSlug: 'india' },
  { code: 'us', oldSlug: 'united-states' },
  { code: 'ca', oldSlug: 'canada' },
] as const;

export type CityPageCountryCode = (typeof CITY_PAGE_COUNTRIES)[number]['code'];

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

/** The country code a segment names, exactly as the canonical URL spells it, or null. */
export function cityPageCountry(segment: string): CityPageCountryCode | null {
  return CITY_PAGE_COUNTRIES.find((c) => c.code === segment)?.code ?? null;
}

/** The segment decoded, or null when it is not valid percent-encoding (left to 404). */
function decode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Where a request for a city page should go instead, or null when it is already the
 * canonical address (or not a city page at all). `pathname` is the raw request path;
 * `prefixedLocales` are the locales that appear in the URL (all but the default).
 */
export function cityPageRedirect(
  pathname: string,
  prefixedLocales: readonly string[],
): string | null {
  const parts = pathname.split('/').filter(Boolean);
  const prefix = parts[0] && prefixedLocales.includes(parts[0]) ? `/${parts.shift()}` : '';
  if (parts[0] !== 'events') return null;

  let code: CityPageCountryCode | null = null;
  let citySegment: string | undefined;
  if (parts.length === 4 && parts[1].toLowerCase() === 'in') {
    // The old `/events/in/<country name>/<city>`.
    const country = decode(parts[2])?.toLowerCase();
    code = CITY_PAGE_COUNTRIES.find((c) => c.oldSlug === country)?.code ?? null;
    citySegment = parts[3];
  } else if (parts.length === 3) {
    code = cityPageCountry(parts[1].toLowerCase());
    citySegment = parts[2];
  }
  if (!code || !citySegment) return null;

  const decoded = decode(citySegment);
  const city = decoded === null ? '' : placeSlug(decoded);
  if (!city) return null;
  const target = `${prefix}/events/${code}/${city}`;
  return target === pathname ? null : target;
}
