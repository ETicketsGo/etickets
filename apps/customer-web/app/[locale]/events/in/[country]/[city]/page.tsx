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
import { buildBreadcrumbJsonLd, buildItemListJsonLd } from '@/lib/structured-data';
import {
  eventsInCity,
  isCitySlug,
  marketFromSlug,
  nameFromSlug,
  placeSlug,
  summarizeCity,
} from '@/lib/city-pages';

/**
 * Events in one city: `/events/in/india/hyderabad`.
 *
 * Server-rendered from the public catalogue, so the whole page (the list and the facts above
 * it) is in the HTML a crawler reads. What it says, and what it leaves out, is in
 * `lib/city-pages.ts`. It does not read the visitor's location or cookies: the same URL shows
 * the same city to everybody, crawlers included.
 *
 * A city with nothing on still answers (a link to it should not break), but says noindex and
 * is never in the sitemap. A country that is not one of ours, or a segment that cannot be a
 * city name, is a 404.
 */
/*
  The page gutters, as `BRAND_WRAP` in storefront-brand. Spelled out because that module is a
  client module, and a constant imported from one is not a string in a server component.
*/
const WRAP = 'mx-auto max-w-shell px-4 sm:px-6 lg:px-10';

const BUILD_API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';
const apiBase = () => runtimeValue('API_URL', BUILD_API) ?? BUILD_API;

/** The API's page-size ceiling. A city with more shows the first this many, and says so. */
const PAGE_SIZE = 100;

type Params = Promise<{ locale: string; country: string; city: string }>;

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
}

/** The country's name in the page's language: "India" in English, "Inde" in French. */
function countryName(code: string, english: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(code) ?? english;
  } catch {
    return english;
  }
}

async function loadCity(countrySlug: string, citySlug: string): Promise<CityData | null> {
  const market = marketFromSlug(countrySlug);
  if (!market || !isCitySlug(citySlug)) return null;
  const api = apiBase();

  // The city's own spelling, from the cities that have something on in this country.
  const cities = await loadPublic<{ city: string }[]>(
    `${api}/public/location/cities?country=${encodeURIComponent(market.code)}&limit=50`,
  );
  const known =
    cities.kind === 'ok' && Array.isArray(cities.data)
      ? cities.data.find((c) => placeSlug(c.city) === citySlug)?.city
      : undefined;
  const city = known ?? nameFromSlug(citySlug);

  const listing = await loadPublic<{ data?: PublicEventCard[]; meta?: { totalPages?: number } }>(
    `${api}/public/events?city=${encodeURIComponent(city)}&cityCountry=${encodeURIComponent(
      market.name,
    )}&page=1&pageSize=${PAGE_SIZE}`,
  );
  const rows = listing.kind === 'ok' && Array.isArray(listing.data?.data) ? listing.data.data : [];
  return {
    city,
    countryCode: market.code,
    country: market.name,
    events: eventsInCity(rows, citySlug),
    loaded: listing.kind === 'ok',
    truncated: listing.kind === 'ok' && Number(listing.data.meta?.totalPages ?? 1) > 1,
  };
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { locale, country, city: citySlug } = await params;
  const data = await loadCity(country, citySlug);
  if (!data) return { title: 'Page not found', alternates: {} };
  const t = await getTranslations({ locale, namespace: 'storefront.cityPage' });
  const path = `/events/in/${country}/${citySlug}`;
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
    // Nothing on (or the catalogue unreadable): kept out of search results, links followed.
    robots: summary.count > 0 ? siteRobots() : { index: false, follow: isIndexable() },
    alternates: alternatesFor(locale, path),
    ...shareCards({ locale, path, title: `${title} - ETicketsGo`, description }),
  };
}

export default async function CityEventsPage({ params }: { params: Params }) {
  const { locale, country, city: citySlug } = await params;
  const data = await loadCity(country, citySlug);
  if (!data) notFound();
  const t = await getTranslations({ locale, namespace: 'storefront.cityPage' });
  const summary = summarizeCity(data.events);
  const fmt = formatFor(locale);
  const zone = data.events[0]?.venue.timezone ?? null;
  const day = (iso: string) => fmt.dateOnly(iso, undefined, zone ?? undefined);

  const site = canonicalSiteUrl();
  const pageUrl = `${site}${localizedPath(locale, `/events/in/${country}/${citySlug}`)}`;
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
              className="grid gap-6 border-y border-brand-line py-6 sm:grid-cols-2 lg:grid-cols-4"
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
              <ul className="grid gap-x-6 gap-y-10 sm:grid-cols-2 lg:grid-cols-4">
                {data.events.map((event, index) => (
                  <li key={event.id} className="min-w-0">
                    <BrandEventCard event={event} priority={index < 4} />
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
