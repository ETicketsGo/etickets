import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { formatFor } from '@eticketsgo/web-kit/server';
import { runtimeValue } from '@eticketsgo/web-kit/runtime-config';
import type { PublicEventCard } from '@eticketsgo/web-kit';
import { Link } from '@/i18n/navigation';
import { JsonLd } from '@/components/json-ld';
import { BrandEventCard } from '@/components/brand-event-card';
import { BrandEmpty, BrandPage } from '@/components/storefront-brand';
import { MK_SECONDARY } from '@/components/marketing/kit';
import { loadPublic } from '@/lib/public-api';
import { canonicalSiteUrl } from '@/lib/site-url';
import { alternatesFor, isIndexable, localizedPath, shareCards, siteRobots } from '@/lib/seo';
import type { CityPageCountryCode } from '@/lib/city-page-routes';
import { buildBreadcrumbJsonLd, buildItemListJsonLd } from '@/lib/structured-data';
import {
  cityPageVerdict,
  eventsInCity,
  isCitySlug,
  marketForCode,
  nameFromSlug,
  placeSlug,
  summarizeCity,
  type CityPageVerdict,
} from '@/lib/city-pages';

/**
 * Events in one city: `/events/in/hyderabad`, `/events/us/boise`, `/events/ca/montreal`.
 *
 * One page for every country: `app/[locale]/events/<code>/[city]/page.tsx` re-exports it with
 * its country code (the address and its redirects: `lib/city-page-routes.ts`).
 *
 * Server-rendered from the public catalogue, so the whole page (the list and the facts above
 * it) is in the HTML a crawler reads. What it says, and what it leaves out, is in
 * `lib/city-pages.ts`. It does not read the visitor's location or cookies: the same URL shows
 * the same city to everybody, crawlers included.
 *
 * A city with no venue on the platform is a 404. A known city with fewer than three upcoming
 * events answers 200 but says noindex, follow, and is never in the sitemap (`cityPageVerdict`).
 */
/*
  The page gutters, as `BRAND_WRAP` in storefront-brand. Spelled out because that module is a
  client module, and a constant imported from one is not a string in a server component.
*/
const WRAP = 'mx-auto max-w-shell px-gutter';

const BUILD_API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';
const apiBase = () => runtimeValue('API_URL', BUILD_API) ?? BUILD_API;

/** The API's page-size ceiling. A city with more shows the first this many, and says so. */
const PAGE_SIZE = 100;

type Params = Promise<{ locale: string; city: string }>;

interface CityData {
  city: string;
  /** The market's code, for the country's name in the reader's language. */
  countryCode: string;
  /** The market's English name, as the API filters on it. */
  country: string;
  events: PublicEventCard[];
  /** False when the catalogue could not be read: the page then says nothing about counts. */
  loaded: boolean;
  /** More events matched than one page holds. */
  truncated: boolean;
  /** 404, or noindex, or indexed: see `cityPageVerdict`. */
  verdict: CityPageVerdict;
}

/** The country's name in the page's language: "India" in English, "Inde" in French. */
function countryName(code: string, english: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(code) ?? english;
  } catch {
    return english;
  }
}

interface KnownCity {
  city: string;
}

async function loadCity(code: CityPageCountryCode, citySlug: string): Promise<CityData | null> {
  if (!isCitySlug(citySlug)) return null;
  const market = marketForCode(code);
  const api = apiBase();

  /*
    The cities with a venue on the platform, and with them the city's own spelling. A city that
    is not there is a 404 - unless the list could not be read at all, when the page still
    renders (noindex) rather than calling a real city missing because of a network fault.
  */
  const known = await loadPublic<KnownCity[]>(
    `${api}/public/location/known-cities?country=${encodeURIComponent(market.code)}`,
  );
  const knownList = known.kind === 'ok' && Array.isArray(known.data) ? known.data : null;
  const match = knownList?.find((c) => placeSlug(c.city) === citySlug);
  if (knownList && !match) return null;
  if (!match) {
    // The list was unreadable: say nothing we cannot back, and keep it out of the index.
    return {
      city: nameFromSlug(citySlug),
      countryCode: market.code,
      country: market.name,
      events: [],
      loaded: false,
      truncated: false,
      verdict: 'noindex',
    };
  }
  const city = match.city;

  const listing = await loadPublic<{ data?: PublicEventCard[]; meta?: { totalPages?: number } }>(
    `${api}/public/events?city=${encodeURIComponent(city)}&cityCountry=${encodeURIComponent(
      market.name,
    )}&page=1&pageSize=${PAGE_SIZE}`,
  );
  const rows = listing.kind === 'ok' && Array.isArray(listing.data?.data) ? listing.data.data : [];
  const events = eventsInCity(rows, citySlug);
  const loaded = listing.kind === 'ok';
  const verdict = cityPageVerdict({ known: true, upcomingCount: events.length });
  return {
    city,
    countryCode: market.code,
    country: market.name,
    events,
    loaded,
    truncated: loaded && Number(listing.data.meta?.totalPages ?? 1) > 1,
    // An unreadable listing is never indexed: the page could not show what it is about.
    verdict: loaded ? verdict : 'noindex',
  };
}

export async function cityPageMetadata(
  code: CityPageCountryCode,
  { params }: { params: Params },
): Promise<Metadata> {
  const { locale, city: citySlug } = await params;
  const data = await loadCity(code, citySlug);
  if (!data) return { title: 'Page not found', alternates: {} };
  const t = await getTranslations({ locale, namespace: 'storefront.cityPage' });
  const path = `/events/${code}/${citySlug}`;
  const summary = summarizeCity(data.events);
  const title = t('metaTitle', {
    city: data.city,
    country: countryName(data.countryCode, data.country, locale),
  });
  const description =
    summary.count > 0
      ? t('metaDescription', {
          count: summary.count,
          city: data.city,
          country: countryName(data.countryCode, data.country, locale),
          categories: summary.categories
            .slice(0, 4)
            .map((c) => c.name)
            .join(', '),
        })
      : t('metaDescriptionEmpty', {
          city: data.city,
          country: countryName(data.countryCode, data.country, locale),
        });
  return {
    title,
    description,
    // Fewer than three upcoming events (or the catalogue unreadable): kept out of search
    // results, its links still followed. Off production every page is noindex, nofollow.
    robots: data.verdict === 'index' ? siteRobots() : { index: false, follow: isIndexable() },
    alternates: alternatesFor(locale, path),
    ...shareCards({ locale, path, title: `${title} - ETicketsGo`, description }),
  };
}

export async function CityEventsPage({
  code,
  params,
}: {
  code: CityPageCountryCode;
  params: Params;
}) {
  const { locale, city: citySlug } = await params;
  const data = await loadCity(code, citySlug);
  if (!data) notFound();
  const t = await getTranslations({ locale, namespace: 'storefront.cityPage' });
  const summary = summarizeCity(data.events);
  const fmt = formatFor(locale);
  const zone = data.events[0]?.venue.timezone ?? null;
  const day = (iso: string) => fmt.dateOnly(iso, undefined, zone ?? undefined);

  const site = canonicalSiteUrl();
  const pageUrl = `${site}${localizedPath(locale, `/events/${code}/${citySlug}`)}`;
  // A US city: each card names its state, so two places of the same name can be told apart.
  const showRegion = code === 'us';
  const jsonLd = [
    buildBreadcrumbJsonLd([
      { name: 'Home', url: `${site}${localizedPath(locale, '/')}` },
      { name: 'Events', url: `${site}${localizedPath(locale, '/events')}` },
      { name: t('heading', { city: data.city }), url: pageUrl },
    ]),
    ...(summary.count > 0
      ? [
          buildItemListJsonLd(
            data.events.map((e) => `${site}${localizedPath(locale, `/events/${e.slug}`)}`),
          ),
        ]
      : []),
  ];

  return (
    <BrandPage>
      <JsonLd data={jsonLd} />
      <div className={`${WRAP} space-y-10 pt-8 lg:pt-14`}>
        <header className="space-y-3">
          <p className="text-brand-eyebrow uppercase text-brand-gold-text">{t('eyebrow')}</p>
          <h1 className="font-brand-display text-brand-d1 text-brand-ink">
            {t('heading', { city: data.city })}
          </h1>
          {summary.count > 0 ? (
            <p className="text-brand-ui text-brand-ink-2">
              {t('summary', {
                count: summary.count,
                city: data.city,
                country: countryName(data.countryCode, data.country, locale),
              })}
            </p>
          ) : null}
        </header>

        {summary.count > 0 ? (
          <>
            {/* Only what can be counted from the events below. */}
            <dl
              aria-label={t('factsLabel', { city: data.city })}
              className="grid grid-cols-1 gap-6 border-y border-brand-line py-6 sm:grid-cols-2 lg:grid-cols-4"
            >
              <div>
                <dt className="text-brand-eyebrow uppercase text-brand-ink-3">{t('countLabel')}</dt>
                <dd className="mt-2 text-brand-ui text-brand-ink">{summary.count}</dd>
              </div>
              {summary.firstDate && summary.lastDate ? (
                <div>
                  <dt className="text-brand-eyebrow uppercase text-brand-ink-3">
                    {t('datesLabel')}
                  </dt>
                  <dd className="mt-2 text-brand-ui text-brand-ink">
                    {day(summary.firstDate) === day(summary.lastDate)
                      ? day(summary.firstDate)
                      : t('dateRange', {
                          from: day(summary.firstDate),
                          to: day(summary.lastDate),
                        })}
                  </dd>
                </div>
              ) : null}
              <div>
                <dt className="text-brand-eyebrow uppercase text-brand-ink-3">
                  {t('categoriesLabel')}
                </dt>
                <dd className="mt-2 text-brand-ui text-brand-ink">
                  {summary.categories
                    .map((c) => t('tally', { name: c.name, count: c.count }))
                    .join(', ')}
                </dd>
              </div>
              <div>
                <dt className="text-brand-eyebrow uppercase text-brand-ink-3">
                  {t('venuesLabel')}
                </dt>
                <dd className="mt-2 text-brand-ui text-brand-ink">
                  {summary.venues.map((v) => v.name).join(', ')}
                </dd>
              </div>
            </dl>

            <section aria-labelledby="city-events-heading" className="space-y-6">
              <h2
                id="city-events-heading"
                className="font-brand-display text-brand-d2 text-brand-ink"
              >
                {t('listHeading', { city: data.city })}
              </h2>
              <ul className="grid grid-cols-1 gap-x-6 gap-y-10 sm:grid-cols-2 lg:grid-cols-4">
                {data.events.map((event, index) => (
                  <li key={event.id} className="min-w-0">
                    <BrandEventCard event={event} priority={index < 4} showRegion={showRegion} />
                  </li>
                ))}
              </ul>
              {data.truncated ? (
                <p className="text-brand-meta text-brand-ink-3">
                  {t('moreShown', { shown: PAGE_SIZE })}
                </p>
              ) : null}
            </section>
            <p>
              <Link href="/events" className={MK_SECONDARY}>
                {t('browseAll')}
              </Link>
            </p>
          </>
        ) : (
          <BrandEmpty
            headingLevel="h2"
            title={t('emptyTitle', { city: data.city })}
            hint={t('emptyHint', { city: data.city })}
            action={
              <Link href="/events" className={MK_SECONDARY}>
                {t('browseAll')}
              </Link>
            }
          />
        )}
      </div>
    </BrandPage>
  );
}
