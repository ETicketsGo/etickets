'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  api,
  Badge,
  ButtonLink,
  Card,
  DataTable,
  Select,
  SearchInput,
  Pagination,
  PageHeader,
  GroupedSummary,
  type GroupSelection,
  Button,
  EmptyState,
  dateOnly,
  type Column,
  type AdminEventRow,
} from '@eticketsgo/web-kit';
import { StatusBadge } from '@/components/status-badge';
import { statusWords } from '@/lib/words';
import { CalendarRange } from 'lucide-react';
import { CountryFilter, CountryLabel, useCountryParam } from '../../../components/country-filter';
import { alreadyHappened } from '@/lib/event-timing';
import { venueZone } from '@eticketsgo/shared-types';
import { EVENT_STATUS_TABS, priceWords, soldWords } from '@/lib/event-list';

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

/**
 * When this event is, in the words somebody uses about it.
 *
 * One session is a date. Several is a run, which is a start and an end. None at all means
 * nobody can buy a ticket to it, and that is the most important thing this cell can say.
 */
function whenItHappens(e: AdminEventRow): { line: string; past: boolean; broken: boolean } {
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
  return {
    line: `${day(e.firstSessionAt)} to ${day(e.lastSessionAt ?? e.firstSessionAt)}`,
    past,
    broken: false,
  };
}

export default function AdminEventsPage() {
  const router = useRouter();
  const [page, setPage] = useState(1);
  const [group, setGroup] = useState<GroupSelection>({});
  /*
    The status this page opens on can be named in the link.

    The action centre on the landing page counts each queue and links straight to it. Those
    links were landing on an UNFILTERED list, so "5 events waiting for review" took an operator to a
    page where they had to find those rows again - which is the work the count existed to
    save. The same failing as the search boxes that only ever searched the page you were on.

    Seeded once, then editable: the filter is still a control, not a property of the URL.
  */
  const params = useSearchParams();
  const [status, setStatus] = useState(params.get('status') ?? 'UNDER_REVIEW');
  const [q, setQ] = useState('');
  const [applied, setApplied] = useState('');
  const [country, setCountryParam] = useCountryParam();
  const setCountry = (code: string | undefined) => {
    setCountryParam(code);
    setPage(1);
  };

  /*
    How many are waiting, whatever tab is open: the count is the reason to switch to it. Asked
    in the same market as the list, so the number matches what the tab will show.
  */
  const waiting = useQuery({
    queryKey: ['admin', 'events', 'waiting-count', country],
    queryFn: () => api.admin.events({ page: 1, pageSize: 1, status: 'UNDER_REVIEW', country }),
  });

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['admin', 'events', page, status, applied, country, group.groupBy, group.groupKey],
    queryFn: () =>
      api.admin.events({
        page,
        pageSize: 15,
        ...group,
        status: status || undefined,
        q: applied || undefined,
        country,
      }),
  });

  const columns: Column<AdminEventRow>[] = [
    {
      key: 'title',
      header: 'Event',
      /*
        Plain text: the table wraps this first cell in the row's own button (it opens the event),
        so a link in here would be a control inside a control (WCAG 4.1.2, nested-interactive).
        The organizer's link is its own column for that reason.
      */
      render: (e) => (
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-text-primary [overflow-wrap:anywhere]">{e.title}</p>
          <p className="text-caption text-text-muted">{e.category}</p>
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
            <p className="text-caption text-status-warning">{statusWords(e.organization.status)}</p>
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
          <p className="text-caption text-text-muted">
            <CountryLabel stored={e.venue.country} />
          </p>
        </div>
      ),
    },
    {
      key: 'when',
      header: 'When',
      className: 'whitespace-nowrap',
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
              {when.line}
            </p>
            {e.sessionCount > 1 && (
              <p className="text-caption text-text-muted">{e.sessionCount} shows</p>
            )}
            {/* A reviewer must not approve a show that cannot happen; the queue says so, and decides nothing. */}
            {alreadyHappened(e) && (
              <p className="text-caption font-semibold text-status-warning">
                Show already happened
              </p>
            )}
            {/* An event nobody can buy a ticket to looks identical to a healthy one otherwise. */}
            {when.broken && <p className="text-caption text-text-muted">Nothing to sell yet</p>}
          </div>
        );
      },
      sortable: true,
      sortValue: (e) => e.firstSessionAt ?? '',
    },
    {
      key: 'price',
      header: 'Tickets',
      render: (e) => {
        const free = e.ticketing?.isFree ?? e.isFree;
        return (
          <div className="space-y-1">
            <p className="text-text-primary">
              {free ? <Badge tone="info">Free</Badge> : priceWords(e.ticketing, e.isFree)}
            </p>
            <p className="text-caption text-text-muted">{soldWords(e.ticketing)}</p>
          </div>
        );
      },
      sortable: true,
      sortValue: (e) => e.ticketing?.sold ?? -1,
    },
    {
      key: 'status',
      header: 'Status',
      className: 'whitespace-nowrap',
      render: (e) => (
        <div className="space-y-1">
          <StatusBadge status={e.status} />
          <p className="text-caption text-text-muted">Edited {dateOnly(e.updatedAt)}</p>
        </div>
      ),
      sortable: true,
      sortValue: (e) => e.updatedAt,
    },
  ];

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

      <div role="radiogroup" aria-label="Status" className="flex flex-wrap gap-2">
        {EVENT_STATUS_TABS.map((qk) => (
          <button
            key={qk.label}
            type="button"
            role="radio"
            aria-checked={status === qk.value}
            onClick={() => {
              setStatus(qk.value);
              setPage(1);
            }}
            className={`rounded-full border px-3 py-1 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
              status === qk.value
                ? 'border-action-primary bg-tint-primary text-action-primary'
                : 'border-border text-text-secondary hover:bg-background-subtle'
            }`}
          >
            {qk.label}
            {qk.value === 'UNDER_REVIEW' && waiting.data ? (
              <span
                className={`ml-1.5 rounded-full px-1.5 text-xs tabular-nums ${
                  waiting.data.meta.total > 0
                    ? 'bg-status-warning/15 text-status-warning'
                    : 'text-text-muted'
                }`}
              >
                {waiting.data.meta.total}
                <span className="sr-only"> waiting</span>
              </span>
            ) : null}
          </button>
        ))}
      </div>

      <Card>
        <div className="grid gap-3 sm:grid-cols-[1fr_200px_200px]">
          <SearchInput
            value={q}
            onChange={setQ}
            onSubmit={() => {
              setApplied(q.trim());
              setPage(1);
            }}
            placeholder="Search title, organizer or city"
          />
          <Select
            aria-label="Status filter"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
          >
            <option value="">Every status</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s.charAt(0) + s.slice(1).toLowerCase().replaceAll('_', ' ')}
              </option>
            ))}
          </Select>
          <CountryFilter value={country} onChange={setCountry} />
        </div>
      </Card>

      <Card
        title={status === 'UNDER_REVIEW' ? 'Awaiting review' : 'Events'}
        action={data ? <Badge tone="neutral">{data.meta.total} matching</Badge> : undefined}
      >
        <GroupedSummary
          resource="events"
          options={['country', 'organizer']}
          value={group}
          status={status || undefined}
          q={applied || undefined}
          country={country}
          onChange={(next) => {
            // Page 1: the page number belonged to the previous scope, and page 4 of a group with
            // two rows is an empty table that looks like "no results".
            setGroup(next);
            setPage(1);
          }}
        />
        <DataTable
          columns={columns}
          rows={data?.data}
          loading={isLoading}
          error={isError ? "We couldn't load this. Please try again." : undefined}
          onRetry={() => refetch()}
          empty={
            /*
              A search that finds nothing in one status is not an empty queue. Searching for an
              event the reviewer had just approved said "Nothing waiting for review. Every event
              submitted has been decided" - true of the search, false of the queue, which still
              held eighteen. So a search names itself and offers every status in one click.
            */
            applied && status ? (
              <EmptyState
                title={`No ${statusWords(status).toLowerCase()} event matches "${applied}"`}
                hint="It may have another status. Search every status to find it."
                action={
                  <Button
                    variant="outline"
                    onClick={() => {
                      setStatus('');
                      setPage(1);
                    }}
                  >
                    Search every status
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
          onRowClick={(e) => router.push(`/admin/events/${e.id}`)}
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
      </Card>
    </div>
  );
}
