'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  api,
  ADMIN_GROUP_KEY_NONE,
  DataTable,
  EmptyState,
  Pagination,
  Skeleton,
  type AdminEventRow,
  type AdminGroupRow,
  type Column,
} from '@eticketsgo/web-kit';
import { statusWords } from '@/lib/words';

export type EventGroupBy = 'organizer' | 'country' | 'city' | 'category' | 'status';

/** What the list is filtered by, shared by the group counts and each opened group's rows. */
export interface EventScope {
  status?: string;
  q?: string;
  country?: string;
  organizationId?: string;
  city?: string;
  from?: string;
  to?: string;
  sort?: string;
  dir?: 'asc' | 'desc';
}

const GROUPS_PER_PAGE = 20;
const ROWS_PER_GROUP = 10;

/**
 * Events in groups: one line per group with its count, opened in place to its own paged list.
 *
 * The groups are counted and paged by the server (`GET /admin/grouped/events?groupPage=`), the
 * largest first, so grouping by organizer or city stays a short page of lines however many there
 * are - never a wall of chips. Opening a group asks the same list API with that group as a scope,
 * so a group's rows are exactly its count, under every filter on the page.
 */
export function EventGroups({
  groupBy,
  scope,
  columns,
  onRowClick,
}: {
  groupBy: EventGroupBy;
  scope: EventScope;
  columns: Column<AdminEventRow>[];
  onRowClick: (row: AdminEventRow) => void;
}) {
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const { sort: _sort, dir: _dir, ...filters } = scope;
  void _sort;
  void _dir;

  const groups = useQuery({
    queryKey: ['admin', 'events', 'groups', groupBy, filters, page],
    queryFn: () =>
      api.admin.grouped.events({
        groupBy,
        ...filters,
        groupPage: page,
        groupPageSize: GROUPS_PER_PAGE,
      }),
  });

  if (groups.isLoading) return <Skeleton className="h-40 w-full" />;
  if (groups.isError || !groups.data) {
    return <EmptyState compact title="We couldn't load the groups" hint="Please try again." />;
  }
  const total = groups.data.totalGroups ?? groups.data.groups.length;
  if (total === 0) {
    return <EmptyState compact title="No event matches these filters" />;
  }
  const totalPages = Math.max(1, Math.ceil(total / GROUPS_PER_PAGE));
  const toggle = (k: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });

  return (
    <div className="space-y-3">
      <p className="text-brand-meta text-text-muted">
        {total.toLocaleString('en-IN')} {groupNoun(groupBy, total)}, largest first. Open one to see
        its events.
      </p>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {groups.data.groups.map((g) => {
          const k = g.key ?? ADMIN_GROUP_KEY_NONE;
          const isOpen = open.has(k);
          return (
            <li key={k}>
              <div className="flex items-center gap-2 px-3 py-2">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => toggle(k)}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  {isOpen ? (
                    <ChevronDown className="h-4 w-4 shrink-0 text-text-muted" aria-hidden />
                  ) : (
                    <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" aria-hidden />
                  )}
                  <span className="min-w-0 font-medium text-text-primary [overflow-wrap:anywhere]">
                    {groupLabel(groupBy, g)}
                  </span>
                  <span className="ml-auto shrink-0 rounded-full bg-background-subtle px-2 text-brand-label tabular-nums text-text-secondary">
                    {g.count.toLocaleString('en-IN')} {g.count === 1 ? 'event' : 'events'}
                  </span>
                </button>
                {/* A sibling, not inside the toggle: two controls, never one inside another. */}
                {groupBy === 'organizer' && g.key && (
                  <Link
                    href={`/admin/organizers/${g.key}`}
                    className="shrink-0 text-brand-meta text-action-primary underline-offset-4 hover:underline"
                  >
                    Organizer page
                  </Link>
                )}
              </div>
              {isOpen && (
                <div className="border-t border-border bg-background-subtle/40 p-3">
                  <GroupRows
                    groupBy={groupBy}
                    groupKey={k}
                    scope={scope}
                    columns={columns}
                    onRowClick={onRowClick}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {totalPages > 1 && (
        <Pagination
          page={page}
          totalPages={totalPages}
          onChange={(p) => {
            setPage(p);
            setOpen(new Set());
          }}
        />
      )}
    </div>
  );
}

/** One opened group: its events, paged, in the list's own order. */
function GroupRows({
  groupBy,
  groupKey,
  scope,
  columns,
  onRowClick,
}: {
  groupBy: EventGroupBy;
  groupKey: string;
  scope: EventScope;
  columns: Column<AdminEventRow>[];
  onRowClick: (row: AdminEventRow) => void;
}) {
  const [page, setPage] = useState(1);
  const rows = useQuery({
    queryKey: ['admin', 'events', 'group-rows', groupBy, groupKey, scope, page],
    queryFn: () =>
      api.admin.events({
        ...scope,
        status: scope.status || undefined,
        sort: scope.sort as never,
        groupBy: groupBy as never,
        groupKey,
        page,
        pageSize: ROWS_PER_GROUP,
      }),
  });
  return (
    <div className="space-y-3">
      <DataTable
        columns={columns}
        rows={rows.data?.data}
        loading={rows.isLoading}
        error={rows.isError ? "We couldn't load these events. Please try again." : undefined}
        onRetry={() => void rows.refetch()}
        rowKey={(e) => e.id}
        mobile="cards"
        onRowClick={onRowClick}
        empty={<EmptyState compact title="No events in this group" />}
      />
      {rows.data && rows.data.meta.totalPages > 1 && (
        <Pagination page={page} totalPages={rows.data.meta.totalPages} onChange={setPage} />
      )}
    </div>
  );
}

function groupNoun(groupBy: EventGroupBy, n: number): string {
  const one = {
    organizer: 'organizer',
    country: 'country',
    city: 'city',
    category: 'category',
    status: 'status',
  }[groupBy];
  if (n === 1) return one;
  return {
    organizer: 'organizers',
    country: 'countries',
    city: 'cities',
    category: 'categories',
    status: 'statuses',
  }[groupBy];
}

/** A group's name as an operator reads it. */
export function groupLabel(groupBy: EventGroupBy, g: Pick<AdminGroupRow, 'key' | 'label'>): string {
  if (g.key === null) return groupBy === 'city' ? 'No city recorded' : 'Not recorded';
  if (groupBy === 'status') return statusWords(g.label);
  return g.label;
}
