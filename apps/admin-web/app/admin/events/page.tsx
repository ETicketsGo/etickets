'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import {
  api,
  Badge,
  ButtonLink,
  Card,
  DataTable,
  Input,
  Select,
  SearchInput,
  Pagination,
  PageHeader,
  Button,
  EmptyState,
  dateOnly,
  type Column,
  type AdminEventRow,
} from '@eticketsgo/web-kit';
import { StatusBadge } from '@/components/status-badge';
import { statusWords } from '@/lib/words';
import { CalendarRange, SlidersHorizontal } from 'lucide-react';
import { EventGroups, type EventGroupBy } from '@/components/event-groups';
import { CountryFilter, CountryLabel } from '../../../components/country-filter';
import { EventOrganizerPicker, useUrlFilters } from '../../../components/list-filters';
import { alreadyHappened } from '@/lib/event-timing';
import { venueZone } from '@eticketsgo/shared-types';
import {
  EVENT_PAGE_SIZES,
  EVENT_SORTS,
  EVENT_STATUS_TABS,
  parseEventSort,
  priceWords,
  soldWords,
} from '@/lib/event-list';

/**
 * The event moderation queue.
 *
 * ── WHAT A MODERATOR ACTUALLY NEEDS ────────────────────────────────────────────────
 * The list showed the category and the date the ROW was last edited. Neither answers the
 * question being asked. A moderator is deciding about something that happens on a date: whether
 * it is next week or went by a fortnight ago changes what the decision even means, and "updated
 * 19 September" says nothing about it. The category is worth a line under the title, not a
 * column of its own.
 *
 * The search box also filtered the fetched page in the browser, so an event on page two could
 * not be found by typing its name. It reaches the database now.
 *
 * ── AT THE SIZE OF A REAL PLATFORM ─────────────────────────────────────────────────
 * "Group by organizer" drew one chip per organizer above the table: nineteen at 76 events, and a
 * page of nothing but chips at a thousand organizers. Narrowing to one organizer is a search, so
 * it is a type-ahead filter now, beside city and a show-date window; the grouped summary keeps
 * only country, which stays a handful of chips however large the platform grows. Every filter,
 * the order and the page are applied in the database (`apps/api/src/events/admin-event-list.ts`),
 * and every filter lives in the URL so a view can be refreshed and sent to a colleague.
 *
 * The tabs count every status under the other filters in one query, so "Published 412" is the
 * number the Published tab will show, in the market and window on screen.
 */
const STATUSES = [
  'DRAFT',
  'UNDER_REVIEW',
  'PUBLISHED',
  'PAUSED',
  'SOLD_OUT',
  'CANCELLED',
  'COMPLETED',
  'ARCHIVED',
];

const FILTER_KEYS = [
  'group',
  'status',
  'q',
  'country',
  'organizationId',
  'city',
  'from',
  'to',
  'sort',
  'size',
  // 'true': only events a super admin flagged as a test.
  'test',
] as const;

const GROUP_OPTIONS: { value: '' | EventGroupBy; label: string }[] = [
  { value: '', label: 'No grouping' },
  { value: 'organizer', label: 'Organizer' },
  { value: 'country', label: 'Country' },
  { value: 'city', label: 'City' },
  { value: 'category', label: 'Category' },
  { value: 'status', label: 'Status' },
];
const isGroupBy = (v: string): v is EventGroupBy =>
  ['organizer', 'country', 'city', 'category', 'status'].includes(v);

/**
 * When this event is, in the words somebody uses about it.
 *
 * One session is a date. Several is a run, which is a start and an end. None at all means
 * nobody can buy a ticket to it, and that is the most important thing this cell can say.
 */
function whenItHappens(e: AdminEventRow): {
  line: string;
  until?: string;
  past: boolean;
  broken: boolean;
} {
  if (e.sessionCount === 0 || !e.firstSessionAt) {
    return { line: 'No dates set', past: false, broken: true };
  }
  const first = new Date(e.firstSessionAt);
  const last = e.lastSessionAt ? new Date(e.lastSessionAt) : first;
  const past = last.getTime() < Date.now();
  // The venue's calendar: a 7 pm Bengaluru show is on the 20th even to a reviewer in Denver.
  const zone = venueZone(e.venue.timezone, e.venue.country) ?? undefined;
  const day = (iso: string) => dateOnly(iso, 'en-IN', zone);
  if (e.sessionCount === 1) return { line: day(e.firstSessionAt), past, broken: false };
  // Start and end each on their own line, so a narrow column never breaks a date in half.
  return {
    line: day(e.firstSessionAt),
    until: `to ${day(e.lastSessionAt ?? e.firstSessionAt)}`,
    past,
    broken: false,
  };
}

export default function AdminEventsPage() {
  const router = useRouter();
  /*
    The status this page opens on can be named in the link.

    The action centre on the landing page counts each queue and links straight to it
    (`?status=UNDER_REVIEW`). A clean link still opens on the review queue; "All" is written as an
    explicit empty `status=` so it survives a refresh too.
  */
  const filters = useUrlFilters(FILTER_KEYS, { status: 'UNDER_REVIEW', size: '15' });
  const v = filters.values;
  const status = v.status;
  const order = parseEventSort(v.sort);
  const pageSize = EVENT_PAGE_SIZES.includes(Number(v.size)) ? Number(v.size) : 15;

  const [page, setPage] = useState(1);
  const groupBy = isGroupBy(v.group) ? v.group : null;
  /*
    The rarer filters fold away. Open on arrival when one of them is already set (a shared link),
    so nothing that narrows the list is ever hidden from the person reading it.
  */
  const advancedSet = [
    v.country,
    v.city,
    v.from,
    v.to,
    v.sort,
    v.size !== '15' ? v.size : '',
  ].filter(Boolean).length;
  const [moreOpen, setMoreOpen] = useState(advancedSet > 0);
  // What is typed, before it is applied: a search or a city is asked for on Enter, not per key.
  const [q, setQ] = useState(v.q);
  const [city, setCity] = useState(v.city);
  useEffect(() => setQ(v.q), [v.q]);
  useEffect(() => setCity(v.city), [v.city]);
  /*
    Back to page 1 whenever any filter, the order or the page size changes: the page number
    belonged to the previous question, and page 4 of a list of two rows is an empty table that
    looks like "no results".
  */
  useEffect(() => setPage(1), [filters.signature]);

  // The filters every query on this page shares. `status` is added only where it applies.
  const scope = {
    q: v.q || undefined,
    country: v.country || undefined,
    organizationId: v.organizationId || undefined,
    city: v.city || undefined,
    from: v.from || undefined,
    to: v.to || undefined,
    test: v.test === 'true' ? ('true' as const) : undefined,
  };

  /*
    Every tab's number, in one query under every filter but the status - so each number is what
    that tab will list, in the market, organizer, city and window on screen.
  */
  const counts = useQuery({
    queryKey: ['admin', 'events', 'status-counts', scope],
    queryFn: () => api.admin.eventStatusCounts(scope),
    enabled: !filters.invalidWindow,
  });

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['admin', 'events', 'list', page, pageSize, status, order, scope],
    queryFn: () =>
      api.admin.events({
        page,
        pageSize,
        ...scope,
        ...order,
        status: status || undefined,
      }),
    // Grouped, each opened group asks for its own rows instead.
    enabled: !filters.invalidWindow && !groupBy,
  });

  const columns: Column<AdminEventRow>[] = [
    {
      key: 'title',
      header: 'Event',
      className: 'min-w-[11rem]',
      /*
        Plain text: the table wraps this first cell in the row's own button (it opens the event),
        so a link in here would be a control inside a control (WCAG 4.1.2, nested-interactive).
        The organizer's link is its own column for that reason.
      */
      render: (e) => (
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-text-primary [overflow-wrap:anywhere]">{e.title}</p>
          <p className="text-brand-meta text-text-muted">
            {e.category}
            {e.testMarkedAt && (
              <span className="ml-2 font-medium text-status-warning">Test event</span>
            )}
          </p>
        </div>
      ),
    },
    {
      key: 'organizer',
      header: 'Organizer',
      render: (e) => (
        <div className="min-w-0 space-y-1">
          <Link
            href={`/admin/organizers/${e.organization.id ?? e.organizationId}`}
            onClick={(ev) => ev.stopPropagation()}
            className="text-action-primary underline-offset-4 [overflow-wrap:anywhere] hover:underline"
          >
            {e.organization.name}
          </Link>
          {e.organization.status && e.organization.status !== 'APPROVED' && (
            <p className="text-brand-meta text-status-warning">
              {statusWords(e.organization.status)}
            </p>
          )}
        </div>
      ),
    },
    {
      key: 'where',
      header: 'Where',
      render: (e) => (
        <div className="space-y-1">
          <p className="text-text-primary">{e.venue.city}</p>
          <p className="text-brand-meta text-text-muted">
            <CountryLabel stored={e.venue.country} />
          </p>
        </div>
      ),
    },
    /*
      No column sorts itself any more. A header click sorted only the fifteen rows on screen, which
      at a thousand events is a different answer from the one the "Sort by" control gives - and
      both looked like "sorted". The order is chosen once, above the table, and applied in the
      database across every page.
    */
    {
      key: 'when',
      header: 'When',
      render: (e) => {
        const when = whenItHappens(e);
        return (
          <div className="space-y-1">
            <p
              className={
                when.broken
                  ? 'text-status-warning'
                  : when.past
                    ? 'text-text-muted'
                    : 'text-text-primary'
              }
            >
              <span className="whitespace-nowrap">{when.line}</span>
              {when.until && <span className="block whitespace-nowrap">{when.until}</span>}
            </p>
            {e.sessionCount > 1 && (
              <p className="text-brand-meta text-text-muted">{e.sessionCount} shows</p>
            )}
            {/* A reviewer must not approve a show that cannot happen; the queue says so, and decides nothing. */}
            {alreadyHappened(e) && (
              <p className="text-brand-meta font-semibold text-status-warning">
                Show already happened
              </p>
            )}
            {/* An event nobody can buy a ticket to looks identical to a healthy one otherwise. */}
            {when.broken && <p className="text-brand-meta text-text-muted">Nothing to sell yet</p>}
          </div>
        );
      },
    },
    {
      key: 'price',
      numeric: true,
      header: 'Tickets',
      render: (e) => {
        const free = e.ticketing?.isFree ?? e.isFree;
        return (
          <div className="space-y-1">
            <p className="text-text-primary">
              {free ? <Badge tone="info">Free</Badge> : priceWords(e.ticketing, e.isFree)}
            </p>
            <p className="text-brand-meta text-text-muted">{soldWords(e.ticketing)}</p>
          </div>
        );
      },
    },
    {
      key: 'status',
      header: 'Status',
      render: (e) => (
        <div className="space-y-1">
          <StatusBadge status={e.status} />
          <p className="text-brand-meta text-text-muted">
            Edited <span className="whitespace-nowrap">{dateOnly(e.updatedAt)}</span>
          </p>
        </div>
      ),
    },
  ];

  // Filters beyond the status tab: what an empty list most often has to own up to.
  const narrowed = Boolean(v.q || v.country || v.organizationId || v.city || v.from || v.to);
  // Clears what narrows the list; the status tab, grouping, order and page size stay as chosen.
  const clearAll = () => {
    setQ('');
    setCity('');
    filters.set({ q: '', country: '', organizationId: '', city: '', from: '', to: '' });
  };
  const openEvent = (e: AdminEventRow) => router.push(`/admin/events/${e.id}`);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Events"
        description="Everything on sale across the platform, and everything waiting on a decision."
        action={
          <ButtonLink href="/admin/calendar" variant="outline" size="sm">
            <CalendarRange className="h-4 w-4" aria-hidden /> Calendar
          </ButtonLink>
        }
      />

      <div className="flex flex-wrap gap-2">
        <div role="radiogroup" aria-label="Status" className="contents">
          {EVENT_STATUS_TABS.map((tab) => {
            const n = counts.data
              ? tab.value
                ? (counts.data.counts[tab.value] ?? 0)
                : counts.data.total
              : undefined;
            return (
              <button
                key={tab.label}
                type="button"
                role="radio"
                aria-checked={status === tab.value}
                onClick={() => filters.set({ status: tab.value })}
                className={`rounded-full border px-3 py-1 text-brand-ui font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  status === tab.value
                    ? 'border-action-primary bg-tint-primary text-action-primary'
                    : 'border-border text-text-secondary hover:bg-background-subtle'
                }`}
              >
                {tab.label}
                {n !== undefined && (
                  <span
                    className={`ml-1.5 rounded-full px-1.5 text-brand-label tabular-nums ${
                      tab.value === 'UNDER_REVIEW' && n > 0
                        ? 'bg-status-warning/15 text-status-warning'
                        : 'text-text-muted'
                    }`}
                  >
                    {n.toLocaleString('en-IN')}
                    <span className="sr-only"> {n === 1 ? 'event' : 'events'}</span>
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {/* Not a status: narrows whichever tab is open to events flagged as tests. */}
        <button
          type="button"
          aria-pressed={v.test === 'true'}
          onClick={() => filters.set({ test: v.test === 'true' ? '' : 'true' })}
          className={`rounded-full border border-dashed px-3 py-1 text-brand-ui font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
            v.test === 'true'
              ? 'border-action-primary bg-tint-primary text-action-primary'
              : 'border-border text-text-secondary hover:bg-background-subtle'
          }`}
        >
          Test events only
        </button>
      </div>

      <Card>
        <div className="space-y-3">
          {/*
            One row for what is used every day - search, organizer, grouping - and the rest folded
            under "More filters". Every value lives in the URL, so a view survives a refresh.
          */}
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[min(18rem,100%)] flex-[3_1_22rem]">
              <SearchInput
                value={q}
                onChange={setQ}
                onSubmit={() => filters.set({ q: q.trim() })}
                placeholder="Search title, organizer or city"
              />
            </div>
            <div className="min-w-[min(13rem,100%)] flex-[1_1_13rem]">
              <EventOrganizerPicker
                value={v.organizationId || undefined}
                onChange={(id) => filters.set({ organizationId: id })}
              />
            </div>
            <div className="w-full sm:w-40">
              <Select
                label="Group by"
                value={groupBy ?? ''}
                onChange={(e) => filters.set({ group: e.target.value })}
              >
                {GROUP_OPTIONS.map((o) => (
                  <option key={o.label} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </div>
            <Button
              variant="outline"
              aria-expanded={moreOpen}
              aria-controls="event-more-filters"
              onClick={() => setMoreOpen((o) => !o)}
            >
              <SlidersHorizontal className="h-4 w-4" aria-hidden />
              More filters{advancedSet > 0 ? ` (${advancedSet})` : ''}
            </Button>
          </div>
          {narrowed && (
            <div className="-mt-1 flex justify-end">
              <Button variant="ghost" size="sm" onClick={clearAll}>
                Clear filters
              </Button>
            </div>
          )}

          {moreOpen && (
            <div
              id="event-more-filters"
              className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-2 lg:grid-cols-4"
            >
              <CountryFilter
                label="Country"
                value={v.country || undefined}
                onChange={(code) => filters.set({ country: code })}
              />
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  filters.set({ city: city.trim() });
                }}
              >
                <Input
                  label="City"
                  value={city}
                  placeholder="Whole name, then Enter"
                  onChange={(e) => setCity(e.target.value)}
                  onBlur={() => {
                    if (city.trim() !== v.city) filters.set({ city: city.trim() });
                  }}
                />
              </form>
              <Input
                label="Shows from (UTC)"
                type="date"
                value={v.from}
                max={v.to || undefined}
                onChange={(e) => filters.set({ from: e.target.value })}
              />
              <Input
                label="Shows to (UTC)"
                type="date"
                value={v.to}
                min={v.from || undefined}
                onChange={(e) => filters.set({ to: e.target.value })}
                error={filters.invalidWindow ? 'The end date is before the start date.' : undefined}
              />
              <Select
                label="Status"
                // Distinct from the "Status" tab group above; the e2e suites and assistive
                // technology both find this control by this name.
                aria-label="Status filter"
                value={status}
                onChange={(e) => filters.set({ status: e.target.value })}
              >
                <option value="">Every status</option>
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s.charAt(0) + s.slice(1).toLowerCase().replaceAll('_', ' ')}
                  </option>
                ))}
              </Select>
              <Select
                label="Sort by"
                value={v.sort}
                onChange={(e) => filters.set({ sort: e.target.value })}
              >
                <option value="">
                  {status === 'UNDER_REVIEW' ? 'Waiting longest first' : 'Recently edited first'}
                </option>
                {EVENT_SORTS.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </Select>
              <Select
                label="Rows per page"
                value={String(pageSize)}
                onChange={(e) => filters.set({ size: e.target.value })}
              >
                {EVENT_PAGE_SIZES.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </Select>
              {/* What the two less obvious filters mean, said once, where they are set. */}
              <p className="self-end text-brand-meta text-text-muted sm:col-span-2 lg:col-span-1">
                Dates keep an event with a show starting between them (UTC days, both included).
                City matches the whole name.
              </p>
            </div>
          )}
        </div>
      </Card>

      <Card
        title={status === 'UNDER_REVIEW' ? 'Awaiting review' : 'Events'}
        action={
          !groupBy && data ? (
            <Badge tone="neutral">{data.meta.total.toLocaleString('en-IN')} matching</Badge>
          ) : undefined
        }
      >
        {groupBy && !filters.invalidWindow ? (
          <EventGroups
            groupBy={groupBy}
            scope={{ ...scope, status: status || undefined, ...order }}
            columns={columns}
            onRowClick={openEvent}
          />
        ) : (
          <>
            <DataTable
              columns={columns}
              rows={filters.invalidWindow ? [] : data?.data}
              loading={isLoading && !filters.invalidWindow}
              error={isError ? "We couldn't load this. Please try again." : undefined}
              onRetry={() => refetch()}
              empty={
                /*
              A search that finds nothing in one status is not an empty queue. Searching for an
              event the reviewer had just approved said "Nothing waiting for review. Every event
              submitted has been decided" - true of the search, false of the queue, which still
              held eighteen. So a search names itself and offers every status in one click.
            */
                v.q && status ? (
                  <EmptyState
                    title={`No ${statusWords(status).toLowerCase()} event matches "${v.q}"`}
                    hint="It may have another status. Search every status to find it."
                    action={
                      <Button variant="outline" onClick={() => filters.set({ status: '' })}>
                        Search every status
                      </Button>
                    }
                  />
                ) : narrowed ? (
                  <EmptyState
                    title="No event matches these filters"
                    hint="Try a wider date window, another city, or clear the filters."
                    action={
                      <Button variant="outline" onClick={clearAll}>
                        Clear filters
                      </Button>
                    }
                  />
                ) : (
                  <EmptyState
                    title={
                      status === 'UNDER_REVIEW' ? 'Nothing waiting for review' : 'No event matches'
                    }
                    hint={
                      status === 'UNDER_REVIEW'
                        ? 'Every event submitted has been decided. Change the status filter to see the rest.'
                        : 'Try clearing the status filter, or search by organizer.'
                    }
                  />
                )
              }
              rowKey={(e) => e.id}
              mobile="cards"
              onRowClick={openEvent}
            />
            {data && data.meta.totalPages > 1 && (
              <div className="mt-4">
                <Pagination
                  page={data.meta.page}
                  totalPages={data.meta.totalPages}
                  onChange={setPage}
                />
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
}
