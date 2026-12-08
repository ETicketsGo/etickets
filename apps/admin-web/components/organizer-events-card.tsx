'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  api,
  Badge,
  Card,
  DataTable,
  EmptyState,
  Pagination,
  dateOnly,
  type AdminEventRow,
  type Column,
} from '@eticketsgo/web-kit';
import { venueZone } from '@eticketsgo/shared-types';
import { StatusBadge } from './status-badge';
import { useHolds } from '../lib/capabilities';
import { EVENT_STATUS_TABS, priceWords, soldWords } from '../lib/event-list';

/**
 * Every event of one organizer, on the organizer's page.
 *
 * The organizer page said "Events: 12" and nothing more, so checking what a seller runs meant
 * leaving for the events list and searching their name. This is that list, already scoped: the
 * same API and the same row (`GET /admin/events`, grouped to this organizer), so it needs
 * EVENT_REVIEW like the events list and shows nothing to somebody without it.
 */
export function OrganizerEventsCard({ organizationId }: { organizationId: string }) {
  const mayRead = useHolds('EVENT_REVIEW');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const scope = { groupBy: 'organizer' as const, groupKey: organizationId };

  const list = useQuery({
    queryKey: ['admin', 'events', 'organizer', organizationId, status, page],
    queryFn: () => api.admin.events({ page, pageSize: 10, status: status || undefined, ...scope }),
    enabled: mayRead,
  });
  const waiting = useQuery({
    queryKey: ['admin', 'events', 'organizer', organizationId, 'waiting'],
    queryFn: () => api.admin.events({ page: 1, pageSize: 1, status: 'UNDER_REVIEW', ...scope }),
    enabled: mayRead,
  });

  if (!mayRead) return null;

  const columns: Column<AdminEventRow>[] = [
    {
      key: 'title',
      header: 'Event',
      render: (e) => (
        <div className="min-w-0">
          <Link
            href={`/admin/events/${e.id}`}
            className="font-medium text-action-primary underline-offset-4 [overflow-wrap:anywhere] hover:underline"
          >
            {e.title}
          </Link>
          <p className="text-brand-meta text-text-muted">
            {e.category} · {e.venue.city}
          </p>
        </div>
      ),
    },
    {
      key: 'when',
      header: 'Date',
      className: 'whitespace-nowrap',
      render: (e) => {
        if (!e.firstSessionAt) return <span className="text-status-warning">No dates set</span>;
        const zone = venueZone(e.venue.timezone, e.venue.country) ?? undefined;
        const first = dateOnly(e.firstSessionAt, 'en-IN', zone);
        const last = e.lastSessionAt ? dateOnly(e.lastSessionAt, 'en-IN', zone) : first;
        return (
          <span className="text-text-primary">
            {first === last ? first : `${first} to ${last}`}
          </span>
        );
      },
    },
    {
      key: 'price',
      numeric: true,
      header: 'Price',
      render: (e) =>
        (e.ticketing?.isFree ?? e.isFree) ? (
          <Badge tone="info">Free</Badge>
        ) : (
          <span className="text-text-primary">{priceWords(e.ticketing, e.isFree)}</span>
        ),
    },
    {
      key: 'sold',
      header: 'Sales',
      className: 'whitespace-nowrap',
      render: (e) => <span className="text-text-secondary">{soldWords(e.ticketing)}</span>,
    },
    { key: 'status', header: 'Status', render: (e) => <StatusBadge status={e.status} /> },
  ];

  const pending = waiting.data?.meta.total ?? 0;
  return (
    <Card
      title="Events"
      action={
        pending > 0 ? (
          <Badge tone="warning">{pending} awaiting review</Badge>
        ) : list.data ? (
          <Badge tone="neutral">{list.data.meta.total} shown</Badge>
        ) : undefined
      }
    >
      <div role="radiogroup" aria-label="Status" className="mb-3 flex flex-wrap gap-2">
        {EVENT_STATUS_TABS.map((t) => (
          <button
            key={t.label}
            type="button"
            role="radio"
            aria-checked={status === t.value}
            onClick={() => {
              setStatus(t.value);
              setPage(1);
            }}
            className={`rounded-full border px-3 py-1 text-brand-ui font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
              status === t.value
                ? 'border-action-primary bg-tint-primary text-action-primary'
                : 'border-border text-text-secondary hover:bg-background-subtle'
            }`}
          >
            {t.label}
            {t.value === 'UNDER_REVIEW' && pending > 0 ? ` (${pending})` : ''}
          </button>
        ))}
      </div>
      <DataTable
        columns={columns}
        rows={list.data?.data}
        loading={list.isLoading}
        error={list.isError ? "We couldn't load their events. Please try again." : undefined}
        onRetry={() => void list.refetch()}
        rowKey={(e) => e.id}
        mobile="cards"
        empty={
          <EmptyState
            compact
            title={status ? 'No events with this status' : 'No events yet'}
            hint={status ? 'Choose All to see every event they have.' : undefined}
          />
        }
      />
      {list.data && list.data.meta.totalPages > 1 && (
        <div className="mt-3">
          <Pagination
            page={list.data.meta.page}
            totalPages={list.data.meta.totalPages}
            onChange={setPage}
          />
        </div>
      )}
    </Card>
  );
}
