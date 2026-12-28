'use client';

import { useQueries, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  BRAND_FOCUS,
  BrandButton,
  brandButtonClasses,
  brandChipClasses,
  cityScope,
  countryKey,
  countryName,
  countryPhrase,
  selectedPlace,
  useCity,
} from '@eticketsgo/web-kit';
import { api } from '@/lib/api';
import {
  buyability,
  chooseHero,
  emptyStage,
  featuredRail,
  hasPhoto,
  homeDetailSlugs,
  photosFirst,
  postersFirst,
  type Buyability,
} from '@/lib/home-feed';
import { Link } from '@/i18n/navigation';
import {
  anywhereTotalQuery,
  categoriesQuery,
  eventQuery,
  featuredEventsQuery,
  homeEventsQuery,
  homeMoviesQuery,
  sellableCitiesQuery,
} from '@/lib/storefront-queries';
import { useRecentlyViewed } from '@/lib/use-live-events';
import {
  EventRow,
  EventTile,
  FeatureCard,
  Placeholder,
  PosterCard,
  Rail,
  RailItem,
  SectionHead,
  StageHero,
  sectionLinkClasses,
} from '@/components/home/parts';

/*
  ── THE FRONT DOOR IS A STAGE (docs/design/DESIGN-SYSTEM.md; EXPERIENCE-AUDIT.md C1, C2, C5) ──
  What it replaced: a white box with a sparkle badge, "Find your next experience", a search field
  and six chips, then uniform grids of pastel cards. On a phone the whole first screen was that
  box: no event, no date, no price (C2). It could have been any product (C5).

  What it is now, top to bottom:
    1. A stage hero made of ONE real event in the visitor's scope: its photo under a scrim, the
       title, venue date and time, venue, organizer, "Book tickets" and the From price. The only
       primary action on the page.
    2. Day and kind chips that filter the section under them in place.
    3. An editorial section for the city: a 16:9 feature beside a 4:3 list.
    4. "Now showing": a 2:3 poster rail on a stage band.
    5. Events OUTSIDE the visitor's city, in their own titled group with the city on every card
       and the currency code beside every price (audit C3: a buyer must be able to tell what
       "near me" means and what they will be charged).
    6. Recently viewed, the promises a buyer needs before paying, and the organizer path.

  Nothing here is invented: every figure is a field the public API already returns, every
  price is in the event's own currency, and no event is picked by hand. "Featured" is the API's
  own order (newest listed first) with listings that have a photo ahead of those without, so
  the front door does not lead with a blank.
*/

type ChipKey = 'concerts' | 'comedy' | 'sports' | 'workshops' | 'theatre';

/**
 * The kinds of event offered as chips, and the category names each one covers.
 *
 * A chip appears only when `/public/categories` reports at least one of its names: a chip that
 * can only lead to an empty page reads as "nothing on" (the lesson the old hardcoded list
 * taught, when three of five chips were guaranteed empty). The API matches a category exactly
 * (case aside), so when a kind is stored under two spellings the chip asks for the busier one.
 */
const KIND_CHIPS: { key: ChipKey; names: string[] }[] = [
  { key: 'concerts', names: ['music', 'concert', 'concerts'] },
  { key: 'comedy', names: ['comedy'] },
  { key: 'sports', names: ['sports', 'sport'] },
  { key: 'workshops', names: ['workshop', 'workshops'] },
  { key: 'theatre', names: ['theatre', 'theater'] },
];

type Filter =
  | { kind: 'all' }
  | { kind: 'today' }
  | { kind: 'weekend' }
  | { kind: 'category'; chip: ChipKey; category: string };

/** Now until the end of today, on the visitor's clock. */
function todayRange(): { dateFrom: string; dateTo: string } {
  const now = new Date();
  const end = new Date(now);
  end.setHours(23, 59, 59, 0);
  return { dateFrom: now.toISOString(), dateTo: end.toISOString() };
}

/** This weekend: the coming Saturday 00:00 to Sunday 23:59, on the visitor's clock. */
function weekendRange(): { dateFrom: string; dateTo: string } {
  const now = new Date();
  const daysToSat = (6 - now.getDay() + 7) % 7;
  const sat = new Date(now);
  sat.setDate(now.getDate() + daysToSat);
  sat.setHours(0, 0, 0, 0);
  const sun = new Date(sat);
  sun.setDate(sat.getDate() + 1);
  sun.setHours(23, 59, 59, 0);
  return { dateFrom: sat.toISOString(), dateTo: sun.toISOString() };
}

/** The page's side gutters, matching the header's (DESIGN-SYSTEM.md section 3). */
const WRAP = 'mx-auto max-w-shell px-gutter';

export function DiscoverHome({ recentIds = [] }: { recentIds?: string[] }) {
  const t = useTranslations('home');
  const locale = useLocale();
  const preference = useCity();
  const scope = cityScope(preference);
  const scopeKey = JSON.stringify(scope);
  /*
    Whether the place is known well enough to ask for lists. Until it is (a first visit, before
    the browser has resolved where it is), the page shows its skeleton rather than every
    country's events followed by the visitor's own - the "other page first" flash. A returning
    visitor's place comes from the server (`lib/city-seed.ts`) and is ready at once.
  */
  const ready = preference.ready ?? true;
  const [filter, setFilter] = useState<Filter>({ kind: 'all' });

  /*
    The place as words. English reads it inside a sentence ("Coming up in the United States");
    the French strings put it after a colon, where the bare name is correct.
  */
  const whereCountry = preference.city ? null : preference.country;
  const place =
    preference.city ??
    (whereCountry
      ? locale.startsWith('en')
        ? countryPhrase(whereCountry)
        : countryName(whereCountry)
      : null);

  // Everything on in scope: the hero, and the section under the chips when nothing is chosen.
  const scoped = useQuery({ ...homeEventsQuery(preference), enabled: ready });
  /*
    Whether the page's answer arrived AFTER its first paint: it was drawn as the placeholder (a
    first visit, before the browser knew where it was), or the browser's location answer moved
    the scope the server drew (nobody chose it). Read once, so the server and the first client
    render agree.

    It decides one thing: how tall the empty stage is. The placeholder is the stage plus the
    chips and a feature block - more than a screen - and the empty stage is a few lines. Swapped
    in, it pulled "Before you pay" up from below the fold into the middle of the screen
    (production, no events: 0.35 CLS on a desktop, 0.64 on a phone). Drawn after a placeholder,
    the empty stage is a screen tall instead, so what follows it stays below the fold. A page
    the server drew empty is drawn as before: nothing moves there.
  */
  const [startedPending] = useState(() => scoped.isPending);
  const [firstScopeKey] = useState(scopeKey);
  const settledLate = startedPending || (!preference.chosen && scopeKey !== firstScopeKey);

  const filterParams = useMemo((): Record<string, string> => {
    if (filter.kind === 'today') return todayRange();
    if (filter.kind === 'weekend') return weekendRange();
    if (filter.kind === 'category') return { category: filter.category };
    return {};
    // The ranges are recomputed when the chip is pressed, which is when they should be.
  }, [filter]);
  const filtered = useQuery({
    queryKey: ['events', 'home', scopeKey, filterParams],
    queryFn: () => api.listEvents({ pageSize: '24', ...scope, ...filterParams }),
    enabled: ready && filter.kind !== 'all',
  });

  const categories = useQuery(categoriesQuery());
  const kindChips = useMemo(() => {
    const counts = new Map<string, { name: string; count: number }>();
    for (const c of categories.data ?? []) {
      const key = c.category.trim().toLowerCase();
      const seen = counts.get(key);
      if (!seen || c.count > seen.count)
        counts.set(key, { name: c.category.trim(), count: c.count });
    }
    return KIND_CHIPS.flatMap((chip) => {
      const best = chip.names
        .map((n) => counts.get(n))
        .filter((c): c is { name: string; count: number } => Boolean(c))
        .sort((a, b) => b.count - a.count)[0];
      return best ? [{ key: chip.key, category: best.name }] : [];
    });
  }, [categories.data]);

  /*
    Featured: events a Super Admin featured, in the visitor's place, that can be bought now. The
    API applies the window, "published" and the place; `featuredRail` drops what cannot be
    bought once the event pages have answered. Labelled, never mixed into the ordinary lists.
  */
  const featuredQ = useQuery({ ...featuredEventsQuery(preference), enabled: ready });
  const featuredList = featuredQ.data?.data ?? [];

  const movies = useQuery({ ...homeMoviesQuery(preference), enabled: ready });
  const films = postersFirst(movies.data ?? []).slice(0, 5);

  /*
    Only the selected place. The "More in <country>" and "Elsewhere: <country>" rails that used
    to follow are gone (owner, 2026-10-19, "do we really need Elsewhere part?"): "All cities" is
    the country above, a city is that city alone, and an empty place gets the empty band and
    nothing from somewhere else.
  */
  const place_ = selectedPlace(preference);
  const homeCode = countryKey(place_.country);

  const { events: recent } = useRecentlyViewed(preference, recentIds);

  /*
    Cities we actually sell in, asked for ONLY when the place we are showing has nothing, so
    the empty front door names places with something on instead of an empty picker.
  */
  const nothingHere = scoped.isSuccess && scoped.data.data.length === 0;
  const sellableCities = useQuery({ ...sellableCitiesQuery(homeCode), enabled: nothingHere });
  // Other cities in the SELECTED city's country that have something on: the nearest honest answer.
  const suggestedCities = (
    sellableCities.data && sellableCities.data.length > 0
      ? sellableCities.data
      : preference.topCities
  )
    .filter((c) => c.eventCount > 0 && c.city.toLowerCase() !== preference.city?.toLowerCase())
    .slice(0, 6);
  /*
    Whether ANYTHING is on sale anywhere, asked only when this place has nothing: the unscoped
    public listing's own total, one row long. Without it the page claimed "Other places have
    events on sale" while there were none at all (PROD, 2026-10-14) and offered a city search
    that could only lead to another empty page.
  */
  const anywhere = useQuery({
    ...anywhereTotalQuery(),
    enabled: nothingHere && Boolean(place),
    staleTime: 60_000,
  });
  const empty = emptyStage(
    anywhere.data?.meta.total,
    sellableCities.isLoading ? 0 : suggestedCities.length,
  );

  const all = photosFirst(scoped.data?.data ?? []);
  /*
    Whether the events this page promotes can be bought right now. The listing payload has no
    availability or sales window, so the few events the page features or lists first are read
    from `/public/events/:slug` (the same query, and cache, as the event page itself). Bounded:
    6 hero candidates, 9 listed and 8 recent - at most 23 small reads, cached
    for a minute; nothing else on the page waits for them, and a card shows its price only once
    its own read proves something is on sale.
  */
  const filteredAll = photosFirst(filtered.data?.data ?? []);
  const checkSlugs = [
    ...new Set([
      ...homeDetailSlugs(all),
      ...featuredList.map((e) => e.slug),
      ...(filter.kind === 'all' ? [] : filteredAll.slice(0, 9).map((e) => e.slug)),
      // And the recently viewed below: up to 8, since those already shown above are skipped.
      ...recent.slice(0, 8).map((e) => e.slug),
    ]),
  ];
  const details = useQueries({
    queries: checkSlugs.map((slug) => ({
      ...eventQuery(slug),
      staleTime: 60_000,
      retry: false,
    })),
  });
  const states = new Map<string, Buyability | undefined>(
    checkSlugs.map((slug, i) => {
      const q = details[i];
      // A listing whose page will not open (unpublished since) cannot be bought either.
      return [slug, q.data ? buyability(q.data) : q.isError ? 'CLOSED' : undefined];
    }),
  );
  /*
    The hero needs a photo AND a ticket you can buy now (see `chooseHero`): a review caught a
    sold-out show as the Bengaluru hero, "Book tickets" over a house with no seats left.
    Without one, the stage steps down to a compact band naming the place and the count - the
    same as for a city whose organizers uploaded no art, where a title-only hero once set
    "Free Talk 1791849580330" in 80px type as the face of the page.
  */
  const { hero, pending: heroPending } = chooseHero(all, states);
  const featuredShown = featuredRail(featuredList, states);
  /*
    What can still be bought leads the section; a sold-out or closed listing stays, labelled,
    at the end rather than becoming the 16:9 feature (sort is stable, so the rest keep order).
  */
  const unbuyable = (e: { slug: string }) => {
    const st = states.get(e.slug);
    return st === 'SOLD_OUT' || st === 'CLOSED' ? 1 : 0;
  };
  const lead = (filter.kind === 'all' ? all.filter((e) => e.id !== hero?.id) : filteredAll).sort(
    (a, b) => unbuyable(a) - unbuyable(b),
  );
  /*
    Recently viewed, minus what the stage and the lead already show. With three events in a
    city, the same three were the hero, the lead and "Recently viewed" again below them: one
    inventory drawn three times. Each event is shown once; the shelf is hidden when everything
    in it is already on the page.
  */
  const leadShown = lead.length > 0 && !hasPhoto(lead[0]) ? lead.slice(0, 8) : lead.slice(0, 5);
  const shownAbove = new Set([...(hero ? [hero.id] : []), ...leadShown.map((e) => e.id)]);
  const recentShown = recent.filter((e) => !shownAbove.has(e.id)).slice(0, 4);
  // `isPending`, not `isLoading`: a list waiting for the place is not fetching yet, and is not empty.
  const leadLoading = filter.kind === 'all' ? scoped.isPending : filtered.isPending;
  const leadTotal =
    filter.kind === 'all' ? (scoped.data?.meta.total ?? 0) : (filtered.data?.meta.total ?? 0);

  const kindLabel = filter.kind === 'category' ? t(`chips.${filter.chip}`) : null;
  const leadTitle = (() => {
    if (filter.kind === 'today')
      return place ? t('sections.todayIn', { place }) : t('sections.today');
    if (filter.kind === 'weekend')
      return place ? t('sections.weekendIn', { place }) : t('sections.weekend');
    if (kindLabel) return place ? t('sections.kindIn', { kind: kindLabel, place }) : kindLabel;
    return place ? t('sections.upcomingIn', { place }) : t('sections.upcoming');
  })();

  /** Browse, scoped and filtered the way this section is, for "See all". */
  const seeAllHref = (() => {
    const params = new URLSearchParams();
    if (preference.city) params.set('city', preference.city);
    for (const [k, v] of Object.entries(filterParams)) params.set(k, v);
    const q = params.toString();
    return q ? `/events?${q}` : '/events';
  })();

  const chip = (selected: boolean) => `${brandChipClasses(selected)} h-11 shrink-0 lg:h-9`;

  return (
    <div data-brand="customer" className="bg-brand-canvas font-brand-text text-brand-ink">
      <h1 className="sr-only">{place ? t('page.title', { place }) : t('page.titleAnywhere')}</h1>

      {/* 1. The stage. */}
      {scoped.isPending || heroPending ? (
        <div data-brand-tone="stage" className="bg-brand-canvas">
          <div
            className={`${WRAP} flex min-h-[520px] flex-col justify-end pb-8 lg:min-h-[600px] lg:pb-16`}
          >
            <Placeholder className="h-4 w-40" />
            <Placeholder className="mt-4 h-20 w-full max-w-xl" />
            <Placeholder className="mt-6 h-12 w-48" />
          </div>
        </div>
      ) : scoped.isError ? (
        <section data-brand-tone="stage" className="bg-brand-canvas">
          <div className={`${WRAP} py-16 lg:py-24`}>
            <p className="max-w-prose text-brand-lead text-brand-ink">{t('empty.loadFailed')}</p>
            <BrandButton className="mt-6" onClick={() => void scoped.refetch()}>
              {t('empty.retry')}
            </BrandButton>
          </div>
        </section>
      ) : hero ? (
        <StageHero event={hero} />
      ) : all.length > 0 ? (
        <section data-brand-tone="stage" className="bg-brand-canvas">
          <div className={`${WRAP} py-12 lg:py-16`}>
            <p className="text-brand-eyebrow uppercase text-brand-ink-2">
              {t('page.countOnSale', { count: scoped.data?.meta.total ?? all.length })}
            </p>
            <h2 className="mt-3 max-w-3xl text-balance font-brand-display text-brand-d1 text-brand-ink">
              {place ? t('page.title', { place }) : t('page.titleAnywhere')}
            </h2>
            <span aria-hidden className="mt-6 block h-1 w-10 rounded-full bg-brand-marigold" />
          </div>
        </section>
      ) : (
        /*
          Empty because of WHERE, and it says so - on the stage, where the hero would be.

          "No events yet" on a page quietly narrowed to one city is the most misleading thing
          this product can say: the visitor concludes the platform is dead when there are
          events one city over. So the way out is right here: the cities that have something
          on (real cities with a count, the same action as typing one), and the picker.
          The reverse misleads as much: when nothing is on sale ANYWHERE it says that, and
          offers no search (see `emptyStage`).
        */
        <section
          data-brand-tone="stage"
          data-testid="home-empty-stage"
          className={`bg-brand-canvas ${settledLate ? 'min-h-[100svh]' : ''}`}
        >
          <div className={`${WRAP} py-16 lg:py-24`}>
            <h2 className="max-w-3xl text-balance font-brand-display text-brand-d1 text-brand-ink">
              {!place
                ? t('empty.none')
                : empty === 'nowhere'
                  ? t('empty.noneAnywhere')
                  : t('empty.noneIn', { place })}
            </h2>
            {(!place || empty !== 'pending') && (
              <p className="mt-4 max-w-prose text-brand-lead text-brand-ink-2">
                {!place
                  ? t('empty.noneHint')
                  : empty === 'nowhere'
                    ? t('empty.checkBack')
                    : empty === 'cities'
                      ? t('empty.sellingHere')
                      : t('empty.otherPlaces')}
              </p>
            )}
            {place && (empty === 'cities' || empty === 'elsewhere') && (
              <div className="mt-8 flex flex-wrap items-center gap-3">
                {suggestedCities.map((c) => (
                  <button
                    key={`${c.countryCode ?? c.country}-${c.city}`}
                    type="button"
                    onClick={() =>
                      preference.setCity(c.city, {
                        region: c.region ?? null,
                        country: c.countryCode ?? c.country,
                      })
                    }
                    className={chip(false)}
                  >
                    {c.city}
                    <span className="tabular-nums text-brand-ink-3">{c.eventCount}</span>
                  </button>
                ))}
                <BrandButton variant="quiet" onClick={() => preference.requestPicker()}>
                  {t('empty.searchCity')}
                </BrandButton>
              </div>
            )}
          </div>
        </section>
      )}

      {/* 2 and 3. The chips, and the section they filter. */}
      {!nothingHere && !scoped.isError && (
        <section aria-labelledby="home-lead" className={`${WRAP} pt-6 lg:pt-8`}>
          <div
            role="group"
            aria-label={t('chips.label')}
            className="-mx-gutter flex gap-2 overflow-x-auto px-gutter pb-2 lg:mx-0 lg:flex-wrap lg:overflow-visible lg:px-0"
          >
            <button
              type="button"
              aria-pressed={filter.kind === 'all'}
              onClick={() => setFilter({ kind: 'all' })}
              className={chip(filter.kind === 'all')}
            >
              {t('chips.all')}
            </button>
            <button
              type="button"
              aria-pressed={filter.kind === 'today'}
              onClick={() => setFilter({ kind: 'today' })}
              className={chip(filter.kind === 'today')}
            >
              {t('chips.today')}
            </button>
            <button
              type="button"
              aria-pressed={filter.kind === 'weekend'}
              onClick={() => setFilter({ kind: 'weekend' })}
              className={chip(filter.kind === 'weekend')}
            >
              {t('chips.weekend')}
            </button>
            {/* Films have their own page with showtimes; this chip goes there. */}
            {films.length > 0 && (
              <Link href="/movies" className={chip(false)}>
                {t('chips.movies')}
              </Link>
            )}
            {kindChips.map((k) => {
              const on = filter.kind === 'category' && filter.chip === k.key;
              return (
                <button
                  key={k.key}
                  type="button"
                  aria-pressed={on}
                  onClick={() =>
                    setFilter(
                      on
                        ? { kind: 'all' }
                        : { kind: 'category', chip: k.key, category: k.category },
                    )
                  }
                  className={chip(on)}
                >
                  {t(`chips.${k.key}`)}
                </button>
              );
            })}
          </div>

          {/*
            With "All" chosen and the hero the only event in scope, the section would be a heading
            over nothing; the hero already IS what is on.
          */}
          {(filter.kind !== 'all' || leadLoading || lead.length > 0) && (
            <div className="pt-10 lg:pt-12">
              <SectionHead
                id="home-lead"
                title={leadTitle}
                action={
                  leadTotal > 0 ? (
                    <Link href={seeAllHref} className={sectionLinkClasses()}>
                      {t('sections.seeAll', { count: leadTotal })}
                    </Link>
                  ) : undefined
                }
              />
              {leadLoading ? (
                <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
                  <Placeholder className="aspect-video w-full" />
                  <div className="space-y-4">
                    <Placeholder className="h-20 w-full" />
                    <Placeholder className="h-20 w-full" />
                    <Placeholder className="h-20 w-full" />
                  </div>
                </div>
              ) : lead.length === 0 ? (
                filter.kind === 'all' ? null : (
                  // A filter that found nothing says so, and offers the way back in one press.
                  <div className="rounded-brand-card bg-brand-sunken px-6 py-10 text-center">
                    <p className="font-brand-display text-brand-d3 text-brand-ink">
                      {place ? t('empty.noMatch', { place }) : t('empty.noMatchAnywhere')}
                    </p>
                    <p className="mt-2 text-brand-ui text-brand-ink-2">{t('empty.noMatchHint')}</p>
                    <BrandButton
                      variant="secondary"
                      className="mt-6"
                      onClick={() => setFilter({ kind: 'all' })}
                    >
                      {t('empty.clear')}
                    </BrandButton>
                  </div>
                )
              ) : !hasPhoto(lead[0]) ? (
                /*
                  No photo to lead with: a 16:9 block of title-on-black above the same title
                  read as a broken picture. Rows, two columns from lg, say the same with less.
                */
                <ul className="grid grid-cols-1 gap-x-10 divide-y divide-brand-line lg:grid-cols-2 lg:divide-y-0">
                  {lead.slice(0, 8).map((e) => (
                    <li key={e.id} className="lg:border-b lg:border-brand-line">
                      <EventRow event={e} state={states.get(e.slug)} />
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:gap-10">
                  <FeatureCard event={lead[0]} state={states.get(lead[0].slug)} />
                  {lead.length > 1 && (
                    <ul className="divide-y divide-brand-line lg:-mt-4">
                      {lead.slice(1, 5).map((e) => (
                        <li key={e.id}>
                          <EventRow event={e} state={states.get(e.slug)} />
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* 3b. Featured by the platform team, labelled as such. */}
      {!nothingHere && !scoped.isError && featuredShown.length > 0 && (
        <section
          aria-labelledby="home-featured"
          data-testid="home-featured"
          className={`${WRAP} pt-12 lg:pt-16`}
        >
          <SectionHead id="home-featured" title={t('sections.featured')} />
          <Rail cols={4} label={t('sections.featured')}>
            {featuredShown.map((e) => (
              <RailItem key={e.id}>
                <EventTile event={e} state={states.get(e.slug)} featured />
              </RailItem>
            ))}
          </Rail>
        </section>
      )}

      {/* 4. Now showing, on a stage band. */}
      {films.length > 0 && (
        <section
          data-brand-tone="stage"
          aria-labelledby="home-films"
          className="mt-12 bg-brand-canvas py-12 lg:mt-16 lg:py-16"
        >
          <div className={WRAP}>
            <SectionHead
              id="home-films"
              title={t('sections.nowShowing')}
              action={
                <Link href="/movies" className={sectionLinkClasses()}>
                  {preference.city
                    ? t('sections.allFilmsIn', { place: preference.city })
                    : t('sections.allFilms')}
                </Link>
              }
            />
            <Rail cols={5} phone="poster" label={t('sections.nowShowing')}>
              {films.map((m) => (
                <RailItem key={m.id}>
                  <PosterCard movie={m} />
                </RailItem>
              ))}
            </Rail>
          </div>
        </section>
      )}

      {/*
        5. Recently viewed: current, still on sale, and scoped like everything else here (see
        `useRecentlyViewed` - it was once the one list nothing filtered or kept up to date).
      */}
      {recentShown.length > 0 && (
        <section aria-labelledby="home-recent" className={`${WRAP} pt-12 lg:pt-16`}>
          <SectionHead id="home-recent" title={t('sections.recent')} />
          <Rail cols={4} label={t('sections.recent')}>
            {recentShown.map((e) => (
              <RailItem key={e.id}>
                <EventTile event={e} state={states.get(e.slug)} />
              </RailItem>
            ))}
          </Rail>
        </section>
      )}

      {/*
        What a buyer needs to know before paying a stranger on the internet - three promises the
        product already keeps - and the organizer path, kept and demoted. Quiet on purpose: type
        and hairlines, no icon tiles.
      */}
      <section aria-labelledby="home-trust" className={`${WRAP} pb-16 pt-16 lg:pb-24 lg:pt-24`}>
        <h2 id="home-trust" className="text-brand-eyebrow uppercase text-brand-ink-3">
          {t('trust.title')}
        </h2>
        <div className="mt-6 grid gap-8 border-t border-brand-line pt-8 grid-cols-1 sm:grid-cols-3">
          {(['fees', 'offline', 'refund'] as const).map((k) => (
            <div key={k}>
              <h3 className="font-brand-display text-brand-card text-brand-ink">
                {t(`trust.${k}Title`)}
              </h3>
              <p className="mt-2 max-w-prose text-brand-ui text-brand-ink-2">
                {t(`trust.${k}Body`)}
              </p>
            </div>
          ))}
        </div>
        <div className="mt-6 flex flex-wrap gap-x-6">
          {(
            [
              ['/refunds', 'refundPolicy'],
              ['/terms', 'terms'],
              ['/privacy', 'privacy'],
              ['/contact', 'contact'],
            ] as const
          ).map(([href, key]) => (
            <Link
              key={href}
              href={href}
              className={`inline-flex min-h-11 items-center text-brand-ui text-brand-ink underline decoration-brand-line-strong underline-offset-4 hover:text-brand-gold-text hover:decoration-brand-gold-text ${BRAND_FOCUS}`}
            >
              {t(`trust.${key}`)}
            </Link>
          ))}
        </div>

        {/*
          The organizer path. It points at `/organizers`, the page that explains what we offer,
          never at a console a stranger has no account for.
        */}
        <div className="mt-16 flex flex-col items-start justify-between gap-6 rounded-brand-card border border-brand-line bg-brand-surface p-6 sm:flex-row sm:items-center lg:p-8">
          <div>
            <h2 className="font-brand-display text-brand-d3 text-brand-ink">
              {t('organizers.title')}
            </h2>
            <p className="mt-2 max-w-prose text-brand-ui text-brand-ink-2">
              {t('organizers.body')}
            </p>
          </div>
          <Link href="/organizers" className={brandButtonClasses('secondary', 'md')}>
            {t('organizers.cta')}
          </Link>
        </div>
      </section>
    </div>
  );
}
