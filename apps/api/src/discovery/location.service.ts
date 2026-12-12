import { Inject, Injectable, Optional } from '@nestjs/common';
import { AttendanceMode, EventStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import { countryMatches } from '../common/country';
import { COUNTRY_HEADERS } from './network-country';
import { marketFor } from '@eticketsgo/shared-types';
import {
  NoReverseGeocoder,
  fold,
  REVERSE_GEOCODER,
  type ReverseGeocoder,
} from './geocoding/reverse-geocoder';
import { sessionMayBeOnSaleWhere } from '../events/sales-window';
import { PUBLIC_ORGANIZER } from '../organizations/public-organizer';

/**
 * Where the person browsing is, and which cities we can actually sell them a ticket in.
 *
 * ── WHY THIS IS NOT JUST "CALL A GEOLOCATION API" ──────────────────────────────────
 * Discovery has been able to filter by city for a long time; nothing ever chose one. The
 * hard part was never the lookup, it is deciding what to do with a guess that might be
 * wrong — and every source of location is wrong in a different way:
 *
 *   - The edge header (Cloudflare's `cf-ipcountry` and friends) is free and silent, and is
 *     wrong for anyone on a VPN, a corporate egress, or a mobile carrier that routes
 *     through another state.
 *   - The browser Geolocation API is accurate, and needs a permission prompt that a large
 *     share of people decline — and firing one unprompted on a homepage is hostile.
 *   - The device region (`expo-localization`) needs no permission and tells you where the
 *     phone was *configured*, not where it is.
 *
 * So this service never pretends to know. It returns a guess WITH ITS SOURCE, and the
 * client decides whether that is good enough to apply silently or worth confirming. A
 * coordinate fix is applied; a country guessed from an IP header is offered.
 *
 * ── THE FAILURE THIS EXISTS TO PREVENT ─────────────────────────────────────────────
 * A guessed CITY that matches nothing is a filter nobody asked for and nobody can see, so a
 * resolved city is only ever returned if it is a city we actually sell in — see `resolve()`,
 * which checks its own answer before handing it back.
 *
 * The COUNTRY is deliberately not treated that way. A visitor is scoped to the country they
 * are in whether or not we sell there, because the alternative — dropping the filter for the
 * one person we have nothing for — shows an American a page of Indian events, which is a far
 * more confusing answer than an empty page that explains itself.
 */

/** How the answer was arrived at. The client shows different UI for each. */
export type LocationSource =
  | 'coordinates' // browser/device GPS, offered by the person. Trust it.
  | 'network' // edge header from the IP. A default worth confirming.
  | 'device-region' // the device's configured country. Country only, and only a hint.
  | 'none'; // we genuinely do not know, and say so.

/**
 * The countries discovery works in. A catalogue city outside these is not offered by the picker
 * (an organizer can still sell there; the storefront just does not browse it yet).
 */
export const DISCOVERY_COUNTRIES = ['IN', 'US', 'CA'] as const;

/**
 * One country, one spelling.
 *
 * Venues store whatever an organizer typed - "India" on one row and "IN" on the next - so the
 * picker listed Hyderabad and Bengaluru twice. The read model answers with the market's own name
 * and code instead; stored data is untouched. Null for a country discovery does not cover.
 */
export function discoveryCountry(
  value: string | null | undefined,
): { name: string; code: string } | null {
  const market = marketFor(value);
  if (!market || !(DISCOVERY_COUNTRIES as readonly string[]).includes(market.code)) return null;
  return { name: market.name, code: market.code };
}

/** A city with at least one venue on the platform (see `LocationService.knownCities`). */
export interface KnownCity {
  city: string;
  /** The market's name ("India"). */
  country: string;
  /** ISO 3166-1 alpha-2 of `country`. */
  countryCode: string;
  /** The states or provinces its venues are in, so two same-named places can be told apart. */
  regions: string[];
}

export interface SellableCity {
  city: string;
  /** The market's name ("India"), never the spelling a venue happened to store. */
  country: string;
  /** ISO 3166-1 alpha-2 of `country`. */
  countryCode: string;
  /** How many published, still-upcoming events sit in this city. Never a guess. */
  eventCount: number;
  /**
   * State, province or territory - only on a place found by name (`anywhere`), where two
   * places of the same name are common and the region is what tells them apart.
   */
  region?: string | null;
}

/** How the caller wants the city list narrowed. All optional; omitting all means "everything". */
export interface CitySearch {
  /** Prefix of the city name, matched against each word of it. */
  q?: string;
  /** Restrict to one country, in either spelling. */
  country?: string;
  /** Most-inventory-first cap. The picker asks for a handful; nothing else needs a cap. */
  limit?: number;
  /**
   * Also return real places with nothing on sale (eventCount 0), after every city that has
   * something. Only with a query: it is a search for a named place, never a list of the world.
   */
  anywhere?: boolean;
  /**
   * Ranks this country's places first among those with nothing on sale. Ordering only - unlike
   * `country`, it never hides a place, so the search still finds anywhere in the world.
   */
  prefer?: string;
}

export interface ResolvedLocation {
  country: string | null;
  city: string | null;
  /** State, province or territory of `city`, so two Springfields are two places. */
  region: string | null;
  source: LocationSource;
  /**
   * Whether the client should ask before applying this.
   *
   * True only for a coordinate fix, where the person has already actively consented and the
   * answer is accurate. Everything else is a suggestion.
   */
  confident: boolean;
  /**
   * The country discovery is filtered to, or null when we could not work one out.
   *
   * ── WHY THIS IS NOT JUST `country` ─────────────────────────────────────────────
   * `country` above is the raw guess, from whichever source won. This one is the same
   * country expressed as an instruction: filter the storefront to it. They differ only in
   * the one case that matters — no guess at all — where `country` is null and so is this,
   * and the storefront stays worldwide because there is nothing narrower to say.
   *
   * It does NOT ask whether we have inventory there, and that is the correction. It used to:
   * a country we sold nothing in produced null, which does not narrow the page, it removes
   * the filter — so the one visitor we had nothing for was the only one shown everything,
   * and somebody in the United States browsed a storefront full of Indian events. Scoping
   * to an empty country is the honest answer; the empty state says so in words, and
   * "browse every country" is one click away for anyone who wants to look further.
   */
  scopeCountry: string | null;

  /**
   * A few cities worth offering immediately, most inventory first — NOT the whole list.
   *
   * Deliberately capped and deliberately not called `cities`. It used to be every sellable
   * city, which was fine at six and becomes a payload nobody reads at six hundred; worse,
   * a client holding "all the cities" builds a menu out of them, and a menu of six hundred
   * cities is not a menu. Anything beyond these comes from `GET /public/location/cities?q=`,
   * which is a search.
   */
  topCities: SellableCity[];
}

/**
 * The edge headers we trust, in the order we trust them.
 *
 * Deliberately a short, named list rather than anything clever. These are set by the proxy
 * in front of the API and cannot be forged from outside it — but only if the proxy actually
 * sets them, which is why an unknown deployment resolves to 'none' rather than to whatever
 * a client chose to send.
 */
const CITY_HEADERS = ['cf-ipcity', 'x-vercel-ip-city'] as const;

const CITIES_CACHE_TTL_SECONDS = 300;

/** How many cities `resolve` offers up front. Enough to choose from, few enough to read. */
const RESOLVE_CITY_COUNT = 8;

@Injectable()
export class LocationService {
  private readonly geocoder: ReverseGeocoder;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
    @Optional() @Inject(REVERSE_GEOCODER) geocoder?: ReverseGeocoder,
  ) {
    this.geocoder = geocoder ?? new NoReverseGeocoder();
  }

  /**
   * Cities with something on sale, most inventory first — searched, not enumerated.
   *
   * Derived from live inventory rather than from a static list, so a city cannot appear
   * until the day it has something to sell, and drops out again when it does not. A
   * hardcoded list of "launch cities" would be out of date the first time an organizer in a
   * new city published.
   *
   * The search exists because the picker cannot show them all. At six cities a menu is
   * fine; the platform is being built for hundreds, and the honest answer at that size is a
   * box you type into, which means the filtering has to happen here rather than in a
   * component holding the whole world in memory.
   */
  async cities(query?: CitySearch): Promise<SellableCity[]> {
    const all = await this.allCities();
    const q = query?.q?.trim().toLowerCase();
    const limit = query?.limit ?? all.length;

    const matches = all.filter((c) => {
      if (query?.country && !countryMatches(c.country, query.country)) return false;
      if (!q) return true;
      /*
        Prefix, not substring.

        "san" should offer San Francisco, not Rosande. Substring matching feels cleverer
        and is worse at the only job here: somebody typing the start of the name they
        already have in mind. The exception is a multi-word city — "york" has to find New
        York — so every word of the name is a candidate prefix.
      */
      return c.city
        .toLowerCase()
        .split(/[\s-]+/)
        .some((word) => word.startsWith(q));
    });
    if (!query?.anywhere || !q || matches.length >= limit) return matches.slice(0, limit);

    /*
      Then the rest of the map. A city we sell nothing in is still a city: the customer picks it,
      and the page says "No events available in <city> yet" instead of pretending it is not there.
      Sellable cities stay first and are never repeated as an empty duplicate.
    */
    const places = await this.geocoder.search(q, Math.max(limit * 4, 20));
    const seen = new Set(matches.map((c) => `${fold(c.city)}|${c.countryCode.toLowerCase()}`));
    const extra: SellableCity[] = [];
    for (const p of places) {
      const placeCountry = discoveryCountry(p.country);
      if (!placeCountry) continue;
      if (query.country && !countryMatches(p.country, query.country)) continue;
      const sellable = matches.some(
        (c) =>
          countryMatches(c.country, p.country) &&
          (fold(c.city) === fold(p.city) || fold(c.city) === fold(p.asciiCity ?? '')),
      );
      const key = `${fold(p.city)}|${placeCountry.code.toLowerCase()}|${p.region ?? ''}`;
      if (sellable || seen.has(key)) continue;
      seen.add(key);
      extra.push({
        city: p.city,
        country: placeCountry.name,
        countryCode: placeCountry.code,
        eventCount: 0,
        region: p.region,
      });
    }
    // Stable: within each group the biggest places stay first.
    const prefer = query.prefer;
    if (prefer) {
      extra.sort(
        (a, b) =>
          Number(countryMatches(b.country, prefer)) - Number(countryMatches(a.country, prefer)),
      );
    }
    return [...matches, ...extra].slice(0, limit);
  }

  /** Every sellable city, cached. The filtered view above is derived from this one list. */
  /**
   * The cities of one country that have a venue on the platform, whether or not anything is
   * on there now: the cities a city landing page may exist for.
   *
   * Owner rule (SEO review, 2026-12): "Do not create thousands of empty or thin city pages."
   * A city with no venue at all is a 404 on the storefront, not an empty page. A venue counts
   * once it has hosted an event that went out to the public (`publishedAt` set) and is not
   * online-only, so a venue somebody typed into a draft that never went live does not make a
   * page, and an online event's "venue" (a time zone, not a place) never does.
   *
   * Only names: the same public facts the event pages already print. Cached like `cities`.
   */
  async knownCities(country: string): Promise<KnownCity[]> {
    const market = discoveryCountry(country);
    if (!market) return [];
    const all = await this.cache.getOrSet(
      'location:known-cities',
      CITIES_CACHE_TTL_SECONDS,
      async () => {
        const venues = await this.prisma.venue.findMany({
          where: {
            events: {
              some: {
                publishedAt: { not: null },
                attendanceMode: { not: AttendanceMode.ONLINE },
                // Hosted by an approved organizer: a city known only from a suspended (or
                // never approved) organizer's events does not get a page.
                organization: PUBLIC_ORGANIZER,
              },
            },
          },
          select: { city: true, country: true, region: true },
        });
        const byCity = new Map<string, KnownCity>();
        for (const v of venues) {
          const where = discoveryCountry(v.country);
          const city = v.city?.trim();
          if (!where || !city) continue;
          const key = `${where.code}|${fold(city)}`;
          const region = v.region?.trim() || null;
          const existing = byCity.get(key);
          if (existing) {
            if (region && !existing.regions.includes(region)) existing.regions.push(region);
          } else {
            byCity.set(key, {
              city,
              country: where.name,
              countryCode: where.code,
              regions: region ? [region] : [],
            });
          }
        }
        return [...byCity.values()]
          .map((c) => ({ ...c, regions: [...c.regions].sort() }))
          .sort((a, b) => a.city.localeCompare(b.city));
      },
    );
    return all.filter((c) => c.countryCode === market.code);
  }

  private async allCities(): Promise<SellableCity[]> {
    return this.cache.getOrSet('location:cities', CITIES_CACHE_TTL_SECONDS, async () => {
      /*
        In-person and hybrid events only: an ONLINE event's venue is where its time zone and
        country come from, not a place, and listing "Online" as a city to pick was the result.
        Online events are found from every city of their country instead (public-events).
      */
      const live = {
        status: EventStatus.PUBLISHED,
        // A city with only a suspended (or not yet approved) organizer's events is not offered:
        // picking it would open an empty page. See organizations/public-organizer.ts.
        organization: PUBLIC_ORGANIZER,
        attendanceMode: { not: AttendanceMode.ONLINE },
        // Or running and still on sale (events/sales-window.ts).
        sessions: { some: sessionMayBeOnSaleWhere(new Date()) },
      };
      const venues = await this.prisma.venue.findMany({
        where: { events: { some: live } },
        select: {
          city: true,
          country: true,
          _count: { select: { events: { where: live } } },
        },
      });

      // Two venues in the same city are one entry, and so are two spellings of its country
      // ("India" and "IN"). Folded, but the first spelling seen is kept for display -
      // "Bengaluru" should not become "bengaluru" in the picker just because that is how it
      // normalises.
      const byCity = new Map<string, SellableCity>();
      for (const v of venues) {
        /*
          A venue that has not been asked which country it is in cannot appear in a
          country-scoped list. Placing it under a guessed country is the defect this whole
          change removes - it is how a Chicago venue ended up filed under India - so it is
          left out until somebody answers, rather than filed under the launch market.

          The same goes for a country discovery does not cover (see DISCOVERY_COUNTRIES).
        */
        const country = discoveryCountry(v.country);
        if (!country) continue;
        const key = `${country.code}|${fold(v.city)}`;
        const existing = byCity.get(key);
        if (existing) existing.eventCount += v._count.events;
        else
          byCity.set(key, {
            city: v.city.trim(),
            country: country.name,
            countryCode: country.code,
            eventCount: v._count.events,
          });
      }
      return [...byCity.values()].sort(
        (a, b) => b.eventCount - a.eventCount || a.city.localeCompare(b.city),
      );
    });
  }

  /**
   * Best guess at where this request is from, with the reason attached.
   *
   * Order is by accuracy, not convenience: real coordinates beat the network, the network
   * beats the device's configured region, and no answer at all beats a made-up one.
   */
  async resolve(input: {
    headers: Record<string, string | string[] | undefined>;
    latitude?: number;
    longitude?: number;
    deviceRegion?: string;
  }): Promise<ResolvedLocation> {
    const cities = await this.cities();

    const inCountry = (country: string | null): SellableCity[] =>
      country ? cities.filter((c) => countryMatches(c.country, country)) : [];

    /**
     * The handful to offer up front: the visitor's own country, and only that.
     *
     * ── WHY AN EMPTY LIST IS NOW THE RIGHT ANSWER ────────────────────────────────────
     * This used to fall back to the busiest cities anywhere, reasoning that somewhere to
     * travel to beats an empty picker. In practice a visitor in the United States opened the
     * picker and was offered Hyderabad, which does not read as generous — it reads as a
     * different company's website. We do not sell there yet, and saying so is the honest
     * answer. "Browse every country" is still there for somebody who genuinely wants to look
     * further, which makes leaving your own country a deliberate act rather than a default.
     *
     * Only when we have NO idea where they are does the busiest-anywhere list stand in, and
     * that is not a fallback — with no country there is nothing narrower to offer.
     */
    const offer = (country: string | null): SellableCity[] =>
      (country ? inCountry(country) : cities).slice(0, RESOLVE_CITY_COUNT);

    /**
     * Discovery is scoped to where the visitor is, whether or not we sell there yet.
     *
     * ── WHY THIS NO LONGER ASKS WHETHER WE HAVE INVENTORY ────────────────────────────
     * It used to return null for a country we sell nothing in, which does not narrow the
     * page — it REMOVES the filter. So the one visitor we had nothing for was the one shown
     * everything, and somebody in the United States got a storefront full of Indian events.
     * An empty country now produces an empty page, which the empty state explains, and which
     * is a true statement about this platform rather than a misleading one about them.
     */
    const scope = (country: string | null): string | null => country;

    // 1. Coordinates the person actively offered. The only source good enough to apply
    //    without asking.
    if (typeof input.latitude === 'number' && typeof input.longitude === 'number') {
      /*
        WHERE THE PERSON IS, FROM THE MAP - NEVER FROM WHAT WE SELL.

        This used to look for the nearest cinema with coordinates AND something on sale.
        Almost no cinema carried coordinates and no venue ever did, so Dallas, Boise,
        Hyderabad and Vijayawada all resolved to "no city". The city is now answered by a
        reverse geocoder and kept whether or not anything is on sale there: an empty city
        is an honest empty page ("No events available in Dallas yet"), never a quiet move to
        somewhere that does have events.

        The only use of inventory here is SPELLING: if we sell in the same city under a
        different spelling ("Montreal" for "Montréal"), the filter uses ours so its events
        are found. It never picks a different city.
      */
      const place = await this.geocoder.reverse(input.latitude, input.longitude);
      if (place) {
        const fold = (v: string) => v.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
        const names = [place.city, place.asciiCity].filter(Boolean).map((v) => fold(v!));
        const sameCity = cities.find(
          (c) => countryMatches(c.country, place.country) && names.includes(fold(c.city)),
        );
        return {
          country: place.country,
          // Plain spelling for display ("Thane", not "Thāne") - customer copy is ASCII.
          city: sameCity?.city ?? place.asciiCity ?? place.city,
          region: place.region,
          source: 'coordinates',
          confident: true,
          scopeCountry: scope(place.country),
          topCities: offer(place.country),
        };
      }
      /*
        The geocoder could not name a city (open water, wilderness, or a geocoder that is
        switched off). Nothing is invented: the answer below carries no city, and the client
        says it could not find one and offers the search box.
      */
    }

    // 2. The edge header. Silent, free, and wrong often enough that it is only ever a
    //    suggestion the client should confirm.
    const country = this.firstHeader(input.headers, COUNTRY_HEADERS)?.toUpperCase() ?? null;
    const headerCity = this.firstHeader(input.headers, CITY_HEADERS);
    if (headerCity) {
      /*
        A guess from the network, offered as a suggestion to confirm - and offered whether or
        not we sell there. It used to be dropped unless it matched a city with inventory,
        which made where somebody is depend on what we had for sale.
      */
      const match = cities.find((c) => c.city.toLowerCase() === headerCity.toLowerCase());
      const where = match?.countryCode ?? country;
      return {
        country: where,
        city: match?.city ?? headerCity,
        region: null,
        source: 'network',
        confident: false,
        scopeCountry: scope(where),
        topCities: offer(where),
      };
    }
    if (country) {
      return {
        country,
        /*
          Never a city from inventory. This used to pick the country's only city with events,
          which put a visitor from anywhere in the United States in Boise.
        */
        city: null,
        region: null,
        source: 'network',
        confident: false,
        scopeCountry: scope(country),
        topCities: offer(country),
      };
    }

    // 3. The device's configured region. Country only, and never a city.
    if (input.deviceRegion) {
      return {
        country: input.deviceRegion.toUpperCase(),
        city: null,
        region: null,
        source: 'device-region',
        confident: false,
        scopeCountry: scope(input.deviceRegion.toUpperCase()),
        topCities: offer(input.deviceRegion.toUpperCase()),
      };
    }

    // 4. Nothing. Said plainly, so the client asks instead of guessing.
    return {
      country: null,
      city: null,
      region: null,
      source: 'none',
      confident: false,
      scopeCountry: null,
      topCities: offer(null),
    };
  }

  private firstHeader(
    headers: Record<string, string | string[] | undefined>,
    names: readonly string[],
  ): string | null {
    for (const name of names) {
      const raw = headers[name] ?? headers[name.toLowerCase()];
      const value = Array.isArray(raw) ? raw[0] : raw;
      const trimmed = value?.trim();
      // Cloudflare sends "XX" for anonymising proxies and "T1" for Tor. Both mean "we could
      // not tell", and treating either as a country would produce a filter matching nothing.
      if (trimmed && trimmed !== 'XX' && trimmed !== 'T1') return trimmed;
    }
    return null;
  }
}
