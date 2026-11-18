import { marketFor, type CinemaPricingPolicyFacets } from '@eticketsgo/web-kit';

/**
 * The jurisdiction filter on the cinema pricing policies page, as pure functions.
 *
 * ── WHAT WAS WRONG ─────────────────────────────────────────────────────────────────
 * QA, 2026-11. Choosing United States kept "Municipal corporation", "Multiplex", "AC" and
 * "REGULAR" from India, and the list underneath kept showing Andhra Pradesh. Choosing
 * Telangana kept the city "Vijayawada", which is in Andhra Pradesh, and the resolver then
 * answered for a place that does not exist. Every field was independent state, and nothing
 * cleared what a change of country or state had made meaningless.
 *
 * ── THE RULES ──────────────────────────────────────────────────────────────────────
 * - A new country clears everything under it: state, city and the cinema classification,
 *   whose vocabulary (local body, format, climate, seat class) belongs to a country's orders.
 * - A new state clears the city and the local body, both of which belong to one address.
 * - Once the server says what this jurisdiction holds (`facets`), anything it does not offer is
 *   cleared too: a city no cinema or policy in the state names, a seat class no policy in the
 *   country prices, or a classification question no policy there asks.
 *
 * Nothing here decides a price. The resolver does that on the server; this only stops the form
 * asking it about a place or a cinema that cannot exist.
 */
export interface PlaceFilter {
  country: string;
  region: string;
  city: string;
  localBodyType: string;
  cinemaFormat: string;
  climateType: string;
  seatCategory: string;
}

const BLANK: Omit<PlaceFilter, 'country'> = {
  region: '',
  city: '',
  localBodyType: '',
  cinemaFormat: '',
  climateType: '',
  seatCategory: '',
};

/** Where the page opens: the Vijayawada pilot, the one place with a full rate table. */
export const OPENING_FILTER: PlaceFilter = {
  country: 'India',
  region: 'Andhra Pradesh',
  city: 'Vijayawada',
  localBodyType: 'MUNICIPAL_CORPORATION',
  cinemaFormat: 'MULTIPLEX',
  climateType: 'AC',
  seatCategory: 'REGULAR',
};

/** "Clear filters": the opening country, nothing narrower. */
export function clearedFilter(country = OPENING_FILTER.country): PlaceFilter {
  return { country, ...BLANK };
}

export function changeCountry(_f: PlaceFilter, country: string): PlaceFilter {
  return clearedFilter(country);
}

export function changeRegion(f: PlaceFilter, region: string): PlaceFilter {
  if (region === f.region) return f;
  return { ...f, region, city: '', localBodyType: '' };
}

/** Which classification controls apply here. None until the server has said. */
export function visibleControls(facets: CinemaPricingPolicyFacets | undefined) {
  const c = facets?.classifications;
  return {
    localBodyType: Boolean(c?.localBodyType),
    cinemaFormat: Boolean(c?.cinemaFormat),
    climateType: Boolean(c?.climateType),
    seatCategory: (c?.seatCategories.length ?? 0) > 0,
  };
}

const includesText = (list: readonly string[], value: string) =>
  list.some((v) => v.toLowerCase() === value.toLowerCase());

/**
 * Clear whatever the jurisdiction does not offer. Returns the same object when nothing changes,
 * so it can run in an effect without looping.
 */
export function reconcileFilter(f: PlaceFilter, facets: CinemaPricingPolicyFacets): PlaceFilter {
  const show = visibleControls(facets);
  const next: PlaceFilter = {
    ...f,
    city: f.city && f.region && includesText(facets.cities, f.city) ? f.city : '',
    localBodyType: show.localBodyType ? f.localBodyType : '',
    cinemaFormat: show.cinemaFormat ? f.cinemaFormat : '',
    climateType: show.climateType ? f.climateType : '',
    seatCategory:
      f.seatCategory && includesText(facets.classifications.seatCategories, f.seatCategory)
        ? f.seatCategory
        : '',
  };
  const changed = (Object.keys(next) as (keyof PlaceFilter)[]).some((k) => next[k] !== f[k]);
  return changed ? next : f;
}

/** The list request: the place only, blanks left out so they mean "any". */
export function listParams(f: PlaceFilter, page: number, pageSize = 20) {
  return {
    ...(f.country ? { country: f.country } : {}),
    ...(f.region ? { region: f.region } : {}),
    ...(f.city ? { city: f.city } : {}),
    page,
    pageSize,
  };
}

/**
 * The resolver request: the exact place and the cinema's type. Hidden controls are not sent,
 * and the currency is the country's, so a United States question is not asked in rupees.
 */
export function inspectParams(
  f: PlaceFilter,
  facets: CinemaPricingPolicyFacets | undefined,
): Record<string, string> {
  const show = visibleControls(facets);
  const out: Record<string, string> = { country: f.country };
  const currency = marketFor(f.country)?.currency;
  if (currency) out.currency = currency;
  if (f.region) out.region = f.region;
  if (f.city) out.city = f.city;
  if (show.localBodyType && f.localBodyType) out.localBodyType = f.localBodyType;
  if (show.cinemaFormat && f.cinemaFormat) out.cinemaFormat = f.cinemaFormat;
  if (show.climateType && f.climateType) out.climateType = f.climateType;
  if (show.seatCategory && f.seatCategory) out.seatCategory = f.seatCategory;
  return out;
}

/** "Vijayawada, Andhra Pradesh, India" - narrowest first, blanks skipped. */
export function placeLabel(f: Pick<PlaceFilter, 'country' | 'region' | 'city'>): string {
  return [f.city, f.region, f.country].filter(Boolean).join(', ');
}

/** What an empty list means, in words. Two different situations, so two different messages. */
export function emptyListCopy(
  f: PlaceFilter,
  facets: CinemaPricingPolicyFacets | undefined,
): { title: string; hint: string } {
  if (!facets || !facets.countryHasPolicies) {
    return {
      title: `No jurisdiction-specific cinema policies for ${f.country}.`,
      hint: 'Ordinary platform pricing applies.',
    };
  }
  return {
    title: `No cinema pricing policy is recorded for ${placeLabel(f)}.`,
    hint: `${f.country} has policies elsewhere. Check "What applies right now" above to see what a cinema here would be told.`,
  };
}
