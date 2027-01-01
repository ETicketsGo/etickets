import type { Prisma } from '@prisma/client';
import { countryAliases } from '../../common/country';
import type { DiscoveryContext } from './discovery-strategy.interface';

/**
 * The venue filter for the place the visitor is browsing — one definition for every section.
 *
 * ── WHY ONE FUNCTION ───────────────────────────────────────────────────────────────
 * Explore was the page the country rule never reached. Each section built its own filter
 * from `ctx.city` alone, so a visitor scoped to a COUNTRY with no city chosen — which is
 * every visitor until they pick one — got sections filtered by nothing. The owner opened
 * Explore from the United States and was shown Hyderabad, Mumbai, Boise and Meridian on one
 * screen. Browse and Movies had been fixed; this page had its own copy of the rule and it
 * was the old one.
 *
 * City wins over country, as it does everywhere else: a city already implies its country,
 * and ANDing both would turn one mistyped country into an empty page for a city somebody
 * explicitly chose. Countries are matched through the alias table, because the visitor's
 * scope is an ISO code ("IN") and a venue carries whatever its organizer typed ("India").
 */
export function venueInScope(ctx: Place): Prisma.VenueWhereInput {
  if (ctx.city) return venueInCity(ctx.city, ctx.cityCountry, ctx.region);
  if (ctx.country) return { country: { in: countryAliases(ctx.country), mode: 'insensitive' } };
  return {};
}

/**
 * Where the visitor is browsing: a chosen city with its own country and state, else the
 * visitor's country. `cityCountry` and `region` belong to the CITY and only apply with one;
 * `country` is the visitor's scope and only applies without one.
 */
export type Place = Pick<DiscoveryContext, 'city' | 'cityCountry' | 'region' | 'country'>;

/** Just the place fields of a wider object, for passing on to the list services. */
export function placeOf(p: Place): Place {
  return { city: p.city, cityCountry: p.cityCountry, region: p.region, country: p.country };
}

/**
 * A venue in one city - of ONE country. A city name is not a place: Vancouver is in Canada
 * and in Washington, Hyderabad in India and in Pakistan. Matching the name alone mixed two
 * countries' events (and currencies) on one page as soon as both had something on. The
 * city's own country comes from the picker's selection; the state, when known, splits two
 * Springfields, and a venue with no state on file is kept rather than guessed away. Same
 * rule as the events list (events/public-events.service.ts).
 */
export function venueInCity(
  city: string,
  cityCountry?: string,
  region?: string,
): Prisma.VenueWhereInput {
  return {
    city: { equals: city, mode: 'insensitive' },
    ...(cityCountry ? { country: { in: countryAliases(cityCountry), mode: 'insensitive' } } : {}),
    ...(region
      ? { OR: [{ region: { equals: region, mode: 'insensitive' } }, { region: null }] }
      : {}),
  };
}

/** The part of a cache key that names the place: every field that changes the answer. */
export function placeKey(p: Place): string {
  if (p.city) {
    return `city:${p.city}:${p.cityCountry?.toUpperCase() ?? '-'}:${p.region?.toLowerCase() ?? '-'}`;
  }
  return p.country ? `country:${p.country.toUpperCase()}` : 'all';
}
