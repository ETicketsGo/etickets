/**
 * schema.org JSON-LD for the storefront, built only from facts we hold.
 *
 * -- THE RULE ---------------------------------------------------------------------------
 * Search engines show structured data to people as fact: a price, a date, "Sold out", a
 * star rating. So every field here comes from the public API's own answer or from the
 * company record in code, and a field we do not have is LEFT OUT, never filled with a guess.
 * No ratings, no reviews, no addresses we were not given, no availability the API did not
 * state. Pure functions, so the tests can pin exactly that.
 */

type JsonLd = Record<string, unknown>;

/** JSON-LD for a `<script>` tag. `<` is escaped so a `</script>` in an organizer's text cannot end the tag. */
export function serializeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

export function buildOrganizationJsonLd(input: {
  siteUrl: string;
  /** The company behind the brand, from the entity registry. */
  legalName?: string | null;
  /** A published support mailbox. */
  email?: string | null;
  /**
   * The companies that operate the brand, each in its own country. Used instead of one
   * `legalName` where the page cannot know which market the reader is in.
   */
  operators?: { legalName: string; country: string }[];
  /** What the brand is, in one sentence (the home page description). */
  description?: string | null;
  /** The countries the brand sells in, by name. */
  areaServed?: string[];
  /**
   * The brand's own profiles elsewhere (Instagram and the like). Only URLs the owner supplied
   * (`SOCIAL_PROFILE_URLS`); never guessed, because a wrong sameAs ties the brand to a stranger.
   */
  sameAs?: string[];
}): JsonLd {
  const id = `${input.siteUrl}/#organization`;
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    '@id': id,
    name: 'ETicketsGo',
    url: `${input.siteUrl}/`,
    logo: `${input.siteUrl}/icon-512.png`,
    ...(input.description ? { description: input.description } : {}),
    ...(input.areaServed?.length
      ? { areaServed: input.areaServed.map((name) => ({ '@type': 'Country', name })) }
      : {}),
    ...(input.sameAs?.length ? { sameAs: input.sameAs } : {}),
    ...(input.legalName ? { legalName: input.legalName } : {}),
    ...(input.operators?.length
      ? {
          subOrganization: input.operators.map((o) => ({
            '@type': 'Organization',
            legalName: o.legalName,
            address: { '@type': 'PostalAddress', addressCountry: o.country },
            parentOrganization: { '@id': id },
          })),
        }
      : {}),
    ...(input.email
      ? {
          email: input.email,
          contactPoint: [
            { '@type': 'ContactPoint', contactType: 'customer support', email: input.email },
          ],
        }
      : {}),
  };
}

/**
 * The site, with its search box. `/events?q=` is a real search: the events page reads `q`
 * from the URL and the API matches it against title, organizer, venue and city.
 */
export function buildWebSiteJsonLd(input: { siteUrl: string }): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    '@id': `${input.siteUrl}/#website`,
    name: 'ETicketsGo',
    url: `${input.siteUrl}/`,
    publisher: { '@id': `${input.siteUrl}/#organization` },
    potentialAction: {
      '@type': 'SearchAction',
      target: {
        '@type': 'EntryPoint',
        urlTemplate: `${input.siteUrl}/events?q={search_term_string}`,
      },
      'query-input': 'required name=search_term_string',
    },
  };
}

/** The parts of `GET /public/events/:slug` the Event markup reads. */
export interface EventForStructuredData {
  title: string;
  slug: string;
  description?: string | null;
  isFree?: boolean;
  /** The event is over. Its page has no Event markup: nothing there is on sale. */
  ended?: boolean;
  imagePath?: string | null;
  imageVariants?: Partial<Record<string, string>> | null;
  venue?: {
    name?: string | null;
    city?: string | null;
    country?: string | null;
    region?: string | null;
    address?: string | null;
  } | null;
  timeZone?: string | null;
  organizer?: { name?: string | null; website?: string | null } | null;
  /** 'all_in' for a US event (#785): an offer then quotes only all-in prices, or none. */
  priceDisplayMode?: 'all_in' | 'itemised' | null;
  sessions?: {
    id: string;
    startsAt: string;
    endsAt?: string | null;
    status?: string | null;
    timeZone?: string | null;
    seatBased?: boolean;
    ticketTypes?: {
      priceMinor: number;
      /** A US ticket's all-in price (#785); the offer quotes it where it is sent. */
      allInPriceMinor?: number | null;
      currency: string;
      available?: number | null;
      saleState?: 'ON_SALE' | 'NOT_YET' | 'CLOSED';
    }[];
  }[];
}

/**
 * An instant written in the venue's own clock with its offset (`2026-11-02T19:30:00+05:30`),
 * which is how a reader expects to see the time. Falls back to UTC (`...Z`, itself a valid
 * offset) when the zone is missing or unknown.
 */
export function isoWithOffset(instant: string, timeZone?: string | null): string | null {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return null;
  if (!timeZone) return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
        .formatToParts(date)
        .map((p) => [p.type, p.value]),
    );
    const wall = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    const offsetMin = Math.round((wall - Math.floor(date.getTime() / 1000) * 1000) / 60000);
    const sign = offsetMin >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMin);
    const hh = String(Math.floor(abs / 60)).padStart(2, '0');
    const mm = String(abs % 60).padStart(2, '0');
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${sign}${hh}:${mm}`;
  } catch {
    return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
}

/** Minor units to a decimal string in the currency's own precision (INR 45000 -> "450.00"). */
export function majorUnits(priceMinor: number, currency: string): string | null {
  if (!Number.isFinite(priceMinor) || priceMinor < 0) return null;
  let digits = 2;
  try {
    digits =
      new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
        .maximumFractionDigits ?? 2;
  } catch {
    return null;
  }
  return (priceMinor / 10 ** digits).toFixed(digits);
}

type Session = NonNullable<EventForStructuredData['sessions']>[number];

/**
 * Availability, only where the API said it plainly: a general-admission session whose ticket
 * types all report their sale window and a count. Seat-map sessions count seats elsewhere, a
 * paused session is not "in stock", and an answer we would have to infer is omitted.
 */
function availabilityOf(session: Session): string | null {
  const types = session.ticketTypes ?? [];
  if (types.length === 0 || session.seatBased || session.status !== 'SCHEDULED') return null;
  if (types.some((t) => t.saleState === undefined || typeof t.available !== 'number')) return null;
  const onSale = types.filter((t) => t.saleState === 'ON_SALE');
  if (onSale.some((t) => (t.available ?? 0) > 0)) return 'https://schema.org/InStock';
  if (onSale.length === types.length && onSale.every((t) => t.available === 0)) {
    return 'https://schema.org/SoldOut';
  }
  return null;
}

function offersFor(session: Session, url: string, allIn = false): JsonLd | null {
  const types = session.ticketTypes ?? [];
  if (types.length === 0) return null;
  // An all-in market with a paid ticket the API could give no all-in price for: no offer at all,
  // rather than a face price a search result would show as the price (fail closed, #785).
  if (allIn && types.some((t) => t.priceMinor > 0 && typeof t.allInPriceMinor !== 'number')) {
    return null;
  }
  const currency = types[0].currency;
  // Prices in two currencies cannot be one offer; say nothing rather than mix them.
  if (!currency || types.some((t) => t.currency !== currency)) return null;
  // The price a search result shows is an advertised price: all-in where the API sent one
  // (a US event, #785), the ticket price otherwise - exactly as before for India.
  const minors = types.map((t) =>
    typeof t.allInPriceMinor === 'number' ? t.allInPriceMinor : t.priceMinor,
  );
  const low = majorUnits(Math.min(...minors), currency);
  const high = majorUnits(Math.max(...minors), currency);
  if (low === null || high === null) return null;
  const availability = availabilityOf(session);
  const common = { priceCurrency: currency, url, ...(availability ? { availability } : {}) };
  return types.length === 1
    ? { '@type': 'Offer', price: low, ...common }
    : {
        '@type': 'AggregateOffer',
        lowPrice: low,
        highPrice: high,
        offerCount: types.length,
        ...common,
      };
}

function absolute(base: string, path: string | null | undefined): string | null {
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) return path;
  return `${base.replace(/\/+$/, '')}${path.startsWith('/') ? '' : '/'}${path}`;
}

/**
 * Event markup for an event page: one Event per upcoming date (Google's guidance for an
 * event that runs on several dates), capped. An event with no upcoming date gets none,
 * because an Event without a start date is not valid and we will not make one up.
 */
export function buildEventJsonLd(
  event: EventForStructuredData,
  ctx: { pageUrl: string; apiUrl: string; maxSessions?: number },
): JsonLd[] {
  const sessions = (event.sessions ?? []).slice(0, ctx.maxSessions ?? 10);
  // An ended event gets none: Event markup there would read as a date you can still go to.
  if (!event.title || event.ended || sessions.length === 0) return [];

  const images = [
    ...new Set(
      [event.imageVariants?.full, event.imageVariants?.banner, event.imagePath]
        .map((p) => absolute(ctx.apiUrl, p))
        .filter((u): u is string => Boolean(u)),
    ),
  ];
  const venue = event.venue;
  const address =
    venue && (venue.address || venue.city || venue.country)
      ? {
          '@type': 'PostalAddress',
          ...(venue.address ? { streetAddress: venue.address } : {}),
          ...(venue.city ? { addressLocality: venue.city } : {}),
          ...(venue.region ? { addressRegion: venue.region } : {}),
          ...(venue.country ? { addressCountry: venue.country } : {}),
        }
      : null;
  const location = venue?.name
    ? { '@type': 'Place', name: venue.name, ...(address ? { address } : {}) }
    : null;
  const description = event.description?.trim();
  const organizerName = event.organizer?.name?.trim();
  const organizerUrl =
    event.organizer?.website && /^https?:\/\//i.test(event.organizer.website)
      ? event.organizer.website
      : null;

  return sessions.flatMap((s) => {
    const zone = s.timeZone ?? event.timeZone ?? null;
    const startDate = isoWithOffset(s.startsAt, zone);
    if (!startDate) return [];
    const endDate = s.endsAt ? isoWithOffset(s.endsAt, zone) : null;
    const offers = offersFor(s, ctx.pageUrl, event.priceDisplayMode === 'all_in');
    const scheduled = s.status === 'SCHEDULED' || s.status === 'PAUSED';
    return [
      {
        '@context': 'https://schema.org',
        '@type': 'Event',
        name: event.title,
        url: ctx.pageUrl,
        startDate,
        ...(endDate ? { endDate } : {}),
        ...(scheduled ? { eventStatus: 'https://schema.org/EventScheduled' } : {}),
        ...(location
          ? { eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode', location }
          : {}),
        ...(images.length ? { image: images } : {}),
        ...(description ? { description } : {}),
        ...(organizerName
          ? {
              organizer: {
                '@type': 'Organization',
                name: organizerName,
                ...(organizerUrl ? { url: organizerUrl } : {}),
              },
            }
          : {}),
        ...(offers ? { offers } : {}),
      },
    ];
  });
}

/**
 * An image URL a crawler can fetch: a stored path made absolute on the API, and an absolute
 * URL pointing at OUR image routes moved onto the current API host (a stored poster URL can name
 * an API host that no longer exists; see `portableImageUrl` in web-kit). Anything else as given.
 */
function portableImage(apiUrl: string, url: string | null | undefined): string | null {
  if (!url) return null;
  if (!/^https?:\/\//i.test(url)) return absolute(apiUrl, url);
  const at = url.search(/\/api\/public\/(events|movies)\//);
  return at >= 0 ? absolute(apiUrl, url.slice(at + '/api'.length)) : url;
}

/** The https URLs among `urls`, once each. An organizer's typed "instagram.com/x" is left out. */
function httpsUrls(urls: (string | null | undefined)[]): string[] {
  return [...new Set(urls.filter((u): u is string => Boolean(u && /^https?:\/\//i.test(u))))];
}

/** The parts of `GET /public/movies/:slug` the Movie markup reads. */
export interface MovieForStructuredData {
  title: string;
  posterUrl?: string | null;
  synopsis?: string | null;
  genres?: string[] | null;
  runtimeMinutes?: number | null;
  certificate?: string | null;
  language?: string | null;
  director?: string | null;
  cast?: string[] | null;
  releaseDate?: string | null;
}

/**
 * Movie markup for a film page, from the catalogue's own fields. No rating: the stars on the
 * page are our buyers', and this file never states a rating (see THE RULE above).
 */
export function buildMovieJsonLd(
  movie: MovieForStructuredData,
  ctx: { pageUrl: string; apiUrl: string },
): JsonLd | null {
  const name = movie.title?.trim();
  if (!name) return null;
  const image = portableImage(ctx.apiUrl, movie.posterUrl);
  const description = movie.synopsis?.trim();
  const genres = (movie.genres ?? []).map((g) => g.trim()).filter(Boolean);
  const cast = (movie.cast ?? []).map((c) => c.trim()).filter(Boolean);
  const runtime =
    movie.runtimeMinutes && movie.runtimeMinutes > 0
      ? `PT${Math.round(movie.runtimeMinutes)}M`
      : null;
  const released =
    movie.releaseDate && !Number.isNaN(new Date(movie.releaseDate).getTime())
      ? movie.releaseDate.slice(0, 10)
      : null;
  return {
    '@context': 'https://schema.org',
    '@type': 'Movie',
    name,
    url: ctx.pageUrl,
    ...(image ? { image } : {}),
    ...(description ? { description } : {}),
    ...(genres.length ? { genre: genres } : {}),
    ...(runtime ? { duration: runtime } : {}),
    ...(movie.certificate?.trim() ? { contentRating: movie.certificate.trim() } : {}),
    ...(movie.language?.trim() ? { inLanguage: movie.language.trim() } : {}),
    ...(movie.director?.trim()
      ? { director: { '@type': 'Person', name: movie.director.trim() } }
      : {}),
    ...(cast.length ? { actor: cast.map((n) => ({ '@type': 'Person', name: n })) } : {}),
    ...(released ? { datePublished: released } : {}),
  };
}

/** The parts of `GET /public/organizers/:id` the Organization markup reads. */
export interface OrganizerForStructuredData {
  name: string;
  description?: string | null;
  logoUrl?: string | null;
  website?: string | null;
  twitterUrl?: string | null;
  instagramUrl?: string | null;
  facebookUrl?: string | null;
}

/**
 * Organization markup for an organizer's page. `sameAs` holds only the links the organizer
 * entered themselves, and only real https URLs. No address, no contact details, no rating.
 */
export function buildOrganizerJsonLd(
  organizer: OrganizerForStructuredData,
  ctx: { pageUrl: string; apiUrl: string },
): JsonLd | null {
  const name = organizer.name?.trim();
  if (!name) return null;
  const logo = portableImage(ctx.apiUrl, organizer.logoUrl);
  const description = organizer.description?.trim();
  const sameAs = httpsUrls([
    organizer.website,
    organizer.instagramUrl,
    organizer.twitterUrl,
    organizer.facebookUrl,
  ]);
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    '@id': `${ctx.pageUrl}#organization`,
    name,
    url: ctx.pageUrl,
    ...(logo ? { logo } : {}),
    ...(description ? { description } : {}),
    ...(sameAs.length ? { sameAs } : {}),
  };
}

/** `SOCIAL_PROFILE_URLS`: comma-separated https URLs of the brand's own profiles. */
export function socialProfileUrls(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((u) => u.trim())
    .filter((u) => /^https:\/\/[^\s,]+$/.test(u));
}

/** Home > Events > the event: the trail a search result can show instead of a bare URL. */
export function buildBreadcrumbJsonLd(items: { name: string; url: string }[]): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: item.name,
      item: item.url,
    })),
  };
}

/**
 * The events a list page shows, in the order it shows them, as an ItemList of their URLs.
 * Each URL is an event page with its own Event markup; nothing about the events is repeated
 * here, so this can never disagree with them.
 */
export function buildItemListJsonLd(urls: string[]): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    itemListElement: urls.map((url, i) => ({ '@type': 'ListItem', position: i + 1, url })),
  };
}
