'use client';

import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useTranslations } from 'next-intl';
import {
  BrandButton,
  brandButtonClasses,
  brandChipClasses,
  BRAND_FOCUS,
  useCity,
} from '@eticketsgo/web-kit';
import type {
  DiscoverySection,
  OrganizerSpotlight,
  PublicEventCard,
  PublicMovieCard,
  VenueSpotlight,
} from '@/lib/api';
import type { Buyability } from '@/lib/home-feed';
import { hasPhoto } from '@/lib/home-feed';
import { useBuyability } from '@/lib/use-buyability';
import { discoveryQuery, discoverySectionsQuery, homeEventsQuery } from '@/lib/storefront-queries';
import {
  EXPLORE_TIERS,
  featuredOrder,
  planExplore,
  soonestFirst,
  type ExploreSlot,
} from '@/lib/explore-plan';
import { useCountryWords } from '@/lib/country-words';
import { useRecentlyViewed } from '@/lib/use-live-events';
import { EmptyPlace } from '@/components/place-sections';
import {
  EventRow,
  EventTile,
  FeatureCard,
  Placeholder,
  PosterCard,
  Rail,
  RailItem,
  SectionHead,
  sectionLinkClasses,
} from '@/components/home/parts';
import {
  BRAND_WRAP,
  BrandEmpty,
  BrandPage,
  FilmCard,
  SaveEventButton,
} from '@/components/storefront-brand';
import { Link } from '@/i18n/navigation';

/*
  ── EXPLORE ON THE STAGE (docs/design/DESIGN-SYSTEM.md) ─────────────────────────────────
  What it replaced: a white box with a blurred blue glow and a badge, then every section as the
  same three-column grid of shadowed cards with pastel letter tiles - eight uniform grids in a
  row, about 13,500px tall at 1440 and 27,000px on a phone. It read as a different product from
  the home page one click away.

  What it is now: the same pieces as the home page. A paper header with the page's one primary
  action, the films on a stage band as posters, the featured lead as a 16:9 feature beside a
  4:3 list, and every other list as a rail that scrolls inside itself on a phone (and becomes a
  grid from `lg`).

  WHICH event sections appear, and which events each holds, is `planExplore`
  (lib/explore-plan.ts): chosen by how many events are on sale here, each event shown once.

  A card shows its price only once the event's own page proves a ticket is on sale (see
  `useBuyability`), exactly as on the home page: "From Rs 799" over a sold-out show was the
  misleading price that rule exists to prevent.
*/

type States = Map<string, Buyability | undefined>;

/** A 4:3 event card with the wishlist heart over its picture. */
function Tile({
  event,
  states,
  showCity = false,
}: {
  event: PublicEventCard;
  states: States;
  showCity?: boolean;
}) {
  return (
    <div className="relative">
      <EventTile event={event} state={states.get(event.slug)} showCity={showCity} />
      <SaveEventButton event={event} />
    </div>
  );
}

function EventRail({
  items,
  label,
  states,
  showCity = false,
}: {
  items: PublicEventCard[];
  label: string;
  states: States;
  showCity?: boolean;
}) {
  return (
    <Rail cols={4} label={label}>
      {items.map((e) => (
        <RailItem key={e.id}>
          <Tile event={e} states={states} showCity={showCity} />
        </RailItem>
      ))}
    </Rail>
  );
}

function FilmRail({ items, label }: { items: PublicMovieCard[]; label: string }) {
  return (
    <Rail cols={5} phone="poster" label={label}>
      {items.map((m) => (
        <RailItem key={m.id}>
          <FilmCard movie={m} />
        </RailItem>
      ))}
    </Rail>
  );
}

/**
 * The lead list: a 16:9 feature beside 4:3 rows when the first event has a photo, rows alone
 * when it does not (a 16:9 block of title-on-black above the same title read as a broken
 * picture on the home page, for the same reason).
 */
function LeadList({ items, states }: { items: PublicEventCard[]; states: States }) {
  if (!hasPhoto(items[0])) {
    return (
      <ul className="grid grid-cols-1 gap-x-10 divide-y divide-brand-line lg:grid-cols-2 lg:divide-y-0">
        {items.map((e) => (
          <li key={e.id} className="lg:border-b lg:border-brand-line">
            <EventRow event={e} state={states.get(e.slug)} />
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:gap-10">
      <div className="relative">
        <FeatureCard event={items[0]} state={states.get(items[0].slug)} />
        <SaveEventButton event={items[0]} />
      </div>
      {items.length > 1 && (
        <ul className="divide-y divide-brand-line lg:-mt-4">
          {items.slice(1).map((e) => (
            <li key={e.id}>
              <EventRow event={e} state={states.get(e.slug)} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Organizers and venues as a quiet list of rows: a name, a fact, and where it goes. */
function SpotlightList({
  items,
  label,
}: {
  items: { key: string; href: string; title: string; meta: string }[];
  label: string;
}) {
  return (
    <ul
      aria-label={label}
      className="grid grid-cols-1 gap-x-8 border-t border-brand-line sm:grid-cols-2 lg:grid-cols-3"
    >
      {items.map((item) => (
        <li key={item.key} className="min-w-0 border-b border-brand-line">
          <Link
            href={item.href}
            /*
              `min-w-0` on the LINK, not only on the text inside it: a flex row only lets its
              children shrink when the row itself is allowed to, and without it this was the
              one storefront row that pushed a phone sideways.
            */
            className={`group flex min-h-16 min-w-0 items-center gap-3 rounded-brand-control py-3 ${BRAND_FOCUS}`}
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate font-brand-display text-brand-card text-brand-ink">
                {item.title}
              </span>
              <span className="block truncate text-brand-meta text-brand-ink-2">{item.meta}</span>
            </span>
            <ChevronRight
              className="h-4 w-4 shrink-0 text-brand-ink-3 transition-transform duration-150 motion-safe:group-hover:translate-x-0.5"
              aria-hidden
            />
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** The `storefront.explore` messages, as `useTranslations` hands them to the page. */
type Explore = (key: string, values?: Record<string, string | number>) => string;

function organizerRows(items: OrganizerSpotlight[], t: Explore) {
  return items.map((o) => ({
    key: o.id,
    href: `/organizers/${o.id}`,
    title: o.name,
    meta: t(o.verified ? 'organizerMetaVerified' : 'organizerMeta', { count: o.eventCount }),
  }));
}

function venueRows(items: VenueSpotlight[], t: Explore) {
  return items.map((v) => ({
    key: v.id,
    href: `/events?city=${encodeURIComponent(v.city)}`,
    title: v.name,
    meta: t('venueMeta', { city: v.city, count: v.eventCount }),
  }));
}

/*
  The API titles its composed sections in English ("Organizer spotlight"). The key is the
  stable part, so the title a reader sees comes from the catalogue by key; a section this page
  does not know yet keeps the API's title rather than showing nothing.
*/
const SECTION_TITLES: Record<string, string> = {
  'new-releases': 'sectionNewReleases',
  'organizer-spotlight': 'sectionOrganizerSpotlight',
  popular: 'sectionPopular',
  recommended: 'sectionRecommended',
  'venue-spotlight': 'sectionVenueSpotlight',
  trending: 'sectionTrending',
  weekend: 'sectionWeekend',
};

function sectionTitle(section: DiscoverySection, t: Explore): string {
  const key = SECTION_TITLES[section.key];
  return key ? t(key) : section.title;
}

/**
 * The API sections that are not event lists (films, organizers, venues): drawn from the full
 * page only, and only with enough in them to be a list. Event lists from the API (trending,
 * weekend, popular, recommended, nearby) are planned with everything else instead.
 */
const NON_EVENT_SECTIONS = new Set(['new-releases', 'organizer-spotlight', 'venue-spotlight']);
const NON_EVENT_FROM_TIER = EXPLORE_TIERS.length - 1;
const NON_EVENT_MIN_ITEMS = 3;

/** One composed strategy section, drawn by kind. */
function DynamicSection({ section, states }: { section: DiscoverySection; states: States }) {
  const t = useTranslations('storefront.explore');
  const id = `explore-${section.key}`;
  const title = sectionTitle(section, t);
  let body: React.ReactNode;
  switch (section.kind) {
    case 'movies':
      body = <FilmRail items={section.items as PublicMovieCard[]} label={title} />;
      break;
    case 'organizers':
      body = (
        <SpotlightList
          items={organizerRows(section.items as OrganizerSpotlight[], t)}
          label={title}
        />
      );
      break;
    case 'venues':
      body = (
        <SpotlightList items={venueRows(section.items as VenueSpotlight[], t)} label={title} />
      );
      break;
    case 'events':
    default:
      body = <EventRail items={section.items as PublicEventCard[]} label={title} states={states} />;
      break;
  }
  return (
    <section aria-labelledby={id} className={`${BRAND_WRAP} pt-12 lg:pt-16`}>
      <SectionHead id={id} title={title} />
      {body}
    </section>
  );
}

/** Category links as chips that wrap: a short list a person scans, not a rail. */
function CategoryChips({ items, label }: { items: string[]; label: string }) {
  return (
    <ul aria-label={label} className="flex flex-wrap gap-2">
      {items.map((c) => (
        <li key={c}>
          <Link
            href={`/events?category=${encodeURIComponent(c)}`}
            className={`${brandChipClasses(false)} h-11 lg:h-9`}
          >
            {c}
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function ExplorePage({ recentIds = [] }: { recentIds?: string[] }) {
  const t = useTranslations('storefront.explore');
  const action = useTranslations('common.action');
  const common = useTranslations('common.state');
  const words = useCountryWords();
  /*
    Where the visitor is browsing: the chosen city, else their country, else nowhere.

    Every list on this page is asked for this place, as every other page on the storefront
    already was. Explore used to ask the top half for nothing and the lower half for a city
    only, so a visitor who had not picked a city - every visitor, at first - was shown every
    country. The owner opened it from the United States and got Hyderabad, Mumbai, Boise and
    Meridian on one screen.
  */
  const preference = useCity();
  // The selected city names the page; with none, the country the page is scoped to.
  const where = preference.city ?? (preference.country ? words(preference.country, true) : null);

  // Not asked for until the place is known: see `CityPreference.ready`.
  const ready = preference.ready ?? true;
  // Films and categories. Its event lists are not used here: "trendingEvents" is the newest
  // listings, not what is selling, and its "this weekend" ran from today to Sunday.
  const { data, isPending, isError, refetch } = useQuery({
    ...discoveryQuery(preference),
    enabled: ready,
  });
  // The ranked candidates (trending, weekend, popular, recommended) and the spotlights.
  const sectionsQuery = useQuery({ ...discoverySectionsQuery(preference), enabled: ready });
  // What is on sale here, and how much of it: the total picks the page's shape.
  const eventsQuery = useQuery({ ...homeEventsQuery(preference), enabled: ready });

  const apiSections = sectionsQuery.data?.sections ?? [];
  const candidate = (key: string) =>
    apiSections.find((s) => s.key === key && s.kind === 'events')?.items as
      PublicEventCard[] | undefined;
  const events = eventsQuery.data?.data ?? [];
  const total = eventsQuery.data?.meta.total ?? 0;

  /*
    Recently viewed: current, still on sale, and in this place.

    This page used to render the copies stored in the browser as they were - which is how the
    owner saw shows from 6 to 19 September, all over, at the top of Explore. It now shares one
    implementation with the home page; see `useRecentlyViewed`.
  */
  const { events: recent } = useRecentlyViewed(preference, recentIds);
  // "Continue exploring": the categories of those same events, so it cannot disagree with them.
  const recentCategories = Array.from(new Set(recent.map((e) => e.category))).slice(0, 8);

  // Every event card the page could draw, in page order, so the first ones are checked first.
  const states = useBuyability([
    ...recent.map((e) => e.slug),
    ...soonestFirst(events).map((e) => e.slug),
    ...(['trending', 'weekend', 'popular'] as const).flatMap((k) =>
      (candidate(k) ?? []).map((e) => e.slug),
    ),
  ]);

  const upcoming = soonestFirst(events);
  const plan = planExplore({
    events,
    total,
    recent,
    featured: featuredOrder(upcoming, hasPhoto, (slug) => states.get(slug)),
    upcoming,
    candidates: {
      trending: candidate('trending'),
      weekend: candidate('weekend'),
      popular: candidate('popular'),
      recommended: candidate('recommended'),
    },
  });
  const planned = (slot: ExploreSlot) => plan.sections.find((s) => s.slot === slot)?.items ?? [];
  const recentShown = planned('recent');
  const upcomingShown = planned('upcoming');
  // Whether anything above the list took events from it: then it is "everything else".
  const onlyList = plan.sections.every((s) => s.slot === 'upcoming' || s.slot === 'recent');

  const films = data?.nowShowing ?? [];
  const filmIds = new Set(films.map((m) => m.id));
  // Films, organizers and venues: the full page only, never a film already in "Now showing".
  const otherSections =
    plan.tier >= NON_EVENT_FROM_TIER
      ? apiSections
          .filter((s) => NON_EVENT_SECTIONS.has(s.key))
          .map((s) =>
            s.kind === 'movies'
              ? { ...s, items: (s.items as PublicMovieCard[]).filter((m) => !filmIds.has(m.id)) }
              : s,
          )
          .filter((s) => s.items.length >= NON_EVENT_MIN_ITEMS)
      : [];

  const pending = isPending || eventsQuery.isPending || sectionsQuery.isPending;
  /*
    Nothing at all on sale here. Said once, plainly, with the one control that helps - instead
    of four separate empty sections each apologising for the same fact.
  */
  const nothingHere = !pending && films.length === 0 && total === 0 && recentShown.length === 0;

  /** Browse, for this place: where "See all" goes. */
  const browseHref = preference.city
    ? `/events?city=${encodeURIComponent(preference.city)}`
    : '/events';

  const rail = (slot: ExploreSlot, title: string, hint: string) => {
    const items = planned(slot);
    if (items.length === 0) return null;
    const id = `explore-${slot}`;
    return (
      <section aria-labelledby={id} className={`${BRAND_WRAP} pt-12 lg:pt-16`}>
        <SectionHead id={id} title={title} hint={hint} />
        <EventRail items={items} label={title} states={states} />
      </section>
    );
  };

  return (
    <BrandPage>
      {/*
        What this page is, and its one primary action, on paper. The films right under it are the
        stage band; two dark bands with a strip of paper between them read as a rendering fault.
      */}
      <section>
        <div className={`${BRAND_WRAP} pt-8 lg:pt-14`}>
          <p className="text-brand-eyebrow uppercase text-brand-ink-3">{t('eyebrow')}</p>
          <h1 className="mt-3 max-w-3xl text-balance font-brand-display text-brand-d1 text-brand-ink">
            {t('title')}
          </h1>
          <p className="mt-4 max-w-prose text-brand-lead text-brand-ink-2">{t('lead')}</p>
          <div className="mt-8 flex flex-wrap items-center gap-3">
            <Link href="/movies" className={brandButtonClasses('primary', 'lg')}>
              {t('browseMovies')}
            </Link>
            <Link href="/events" className={brandButtonClasses('secondary', 'lg')}>
              {t('browseEvents')}
            </Link>
          </div>
        </div>
      </section>

      {/* Recently viewed - client-side, hidden when empty. Claims what it shows (see the plan). */}
      {recentShown.length > 0 && (
        <section aria-labelledby="explore-recent" className={`${BRAND_WRAP} pt-12 lg:pt-16`}>
          <SectionHead id="explore-recent" title={t('recentTitle')} hint={t('recentHint')} />
          <EventRail items={recentShown} label={t('recentTitle')} states={states} />
        </section>
      )}

      {isError || eventsQuery.isError ? (
        <div className={`${BRAND_WRAP} pt-12 lg:pt-16`}>
          <BrandEmpty
            title={t('loadError')}
            action={
              <BrandButton
                variant="secondary"
                onClick={() => {
                  void refetch();
                  void eventsQuery.refetch();
                }}
              >
                {action('retry')}
              </BrandButton>
            }
          />
        </div>
      ) : pending ? (
        <div className={`${BRAND_WRAP} space-y-12 pt-12 lg:pt-16`} aria-busy="true">
          <span className="sr-only" role="status">
            {common('loading')}
          </span>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5 lg:gap-6">
            {Array.from({ length: 5 }).map((_, i) => (
              <Placeholder key={i} className="aspect-[2/3] w-full" />
            ))}
          </div>
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
            <Placeholder className="aspect-video w-full" />
            <div className="space-y-4">
              <Placeholder className="h-20 w-full" />
              <Placeholder className="h-20 w-full" />
              <Placeholder className="h-20 w-full" />
            </div>
          </div>
        </div>
      ) : nothingHere && where ? (
        <div className={`${BRAND_WRAP} pt-12 lg:pt-16`}>
          <EmptyPlace place={where} />
        </div>
      ) : (
        <>
          {/* Now showing: posters on a stage band, as on the home page. Absent with no films. */}
          {films.length > 0 && (
            <section
              data-brand-tone="stage"
              aria-labelledby="explore-films"
              className="mt-12 bg-brand-canvas py-12 lg:mt-16 lg:py-16"
            >
              <div className={BRAND_WRAP}>
                <SectionHead
                  id="explore-films"
                  title={t('nowShowing')}
                  hint={t('nowShowingHint')}
                  action={
                    <Link href="/movies" className={sectionLinkClasses()}>
                      {t('seeAllMovies')}
                    </Link>
                  }
                />
                <Rail cols={5} phone="poster" label={t('nowShowing')}>
                  {films.map((m) => (
                    <RailItem key={m.id}>
                      <PosterCard movie={m} />
                    </RailItem>
                  ))}
                </Rail>
              </div>
            </section>
          )}

          {/* The lead of the page, a feature beside a list - from six events on sale. */}
          {planned('featured').length > 0 && (
            <section aria-labelledby="explore-featured" className={`${BRAND_WRAP} pt-12 lg:pt-16`}>
              <SectionHead
                id="explore-featured"
                title={t('featuredTitle')}
                hint={t('featuredHint')}
              />
              <LeadList items={planned('featured')} states={states} />
            </section>
          )}

          {rail('trending', t('trendingTitle'), t('trendingHint'))}
          {rail('weekend', t('weekendTitle'), t('weekendHint'))}
          {rail('popular', t('sectionPopular'), t('popularHint'))}
          {rail('recommended', t('sectionRecommended'), '')}

          {/*
            Everything the sections above did not show, soonest first, and the way to the rest.
            With a handful of events this is the whole page; it is how every event on sale stays
            on it however few sections are drawn.
          */}
          {upcomingShown.length > 0 && (
            <section aria-labelledby="explore-upcoming" className={`${BRAND_WRAP} pt-12 lg:pt-16`}>
              <SectionHead
                id="explore-upcoming"
                title={where ? t('upcomingTitleIn', { place: where }) : t('upcomingTitle')}
                hint={onlyList ? t('upcomingHintAll') : t('upcomingHintRest')}
                action={
                  total > 0 ? (
                    <Link href={browseHref} className={sectionLinkClasses()}>
                      {t('seeAllEvents', { count: total })}
                    </Link>
                  ) : undefined
                }
              />
              <ul className="grid grid-cols-1 gap-x-6 gap-y-8 sm:grid-cols-2 lg:grid-cols-4">
                {upcomingShown.map((e) => (
                  <li key={e.id}>
                    <Tile event={e} states={states} />
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* New releases, organizers and venues: on the full page only (see NON_EVENT_FROM_TIER). */}
          {otherSections.map((section) => (
            <DynamicSection key={section.key} section={section} states={states} />
          ))}

          {/* Browse by category - only when there is a choice to make. */}
          {data && data.categories.length > 1 && (
            <section
              aria-labelledby="explore-categories"
              className={`${BRAND_WRAP} pt-12 lg:pt-16`}
            >
              <SectionHead
                id="explore-categories"
                title={t('categoriesTitle')}
                hint={t('categoriesHint')}
              />
              <CategoryChips items={data.categories} label={t('categoriesTitle')} />
            </section>
          )}

          {/* Continue exploring - client-side, from recently-viewed categories */}
          {recentCategories.length > 0 && (
            <section aria-labelledby="explore-continue" className={`${BRAND_WRAP} pt-12 lg:pt-16`}>
              <SectionHead
                id="explore-continue"
                title={t('continueTitle')}
                hint={t('continueHint')}
              />
              <CategoryChips items={recentCategories} label={t('continueTitle')} />
            </section>
          )}
        </>
      )}
    </BrandPage>
  );
}
