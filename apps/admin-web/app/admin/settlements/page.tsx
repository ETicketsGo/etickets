'use client';

import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import {
  api,
  Button,
  DataTable,
  Badge,
  Card,
  Pagination,
  PageHeader,
  GroupedSummary,
  type GroupSelection,
  EmptyState,
  money,
  recordedAt,
  type Column,
  type SettlementRow,
} from '@eticketsgo/web-kit';
import {
  FilterBar,
  apiFilters,
  useFilterDescription,
  useUrlFilters,
} from '../../../components/list-filters';
import { MoneyStatusPill } from '../../../components/money-status';
import { moneyStatusLabel } from '../../../lib/money-status';

const STATUSES = [
  'PENDING',
  'HELD',
  'ELIGIBLE',
  'APPROVED',
  'TRANSFER_PROCESSING',
  'TRANSFERRED',
  'PARTIALLY_REFUNDED',
  'BLOCKED',
  'FAILED',
  'REVERSED',
];

const PAGE_SIZE = 15;
const FILTER_KEYS = ['country', 'organizationId', 'eventId', 'status', 'from', 'to'] as const;

export default function AdminSettlements() {
  const [page, setPage] = useState(1);
  const [group, setGroup] = useState<GroupSelection>({});
  /*
    The status this page opens on can be named in the link.

    The action centre on the landing page counts each queue and links straight to it. Those
    links were landing on an UNFILTERED list, so "2 settlements blocked" took an operator to a
    page where they had to find those rows again - which is the work the count existed to
    save. The same failing as the search boxes that only ever searched the page you were on.

    Every filter now lives in the URL, so that link is simply the status filter.

    Read-only: these choose which settlements are listed. Nothing here changes a settlement's
    money or state; approve, release and block stay in the dialog, unchanged.
  */
  const filters = useUrlFilters(FILTER_KEYS);
  const { status } = filters.values;
  const scope = apiFilters(filters.values);
  const described = useFilterDescription(filters.values);
  const router = useRouter();

  useEffect(() => setPage(1), [filters.signature]);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['admin', 'settlements', page, filters.signature, group.groupBy, group.groupKey],
    enabled: !filters.invalidWindow,
    queryFn: () =>
      api.admin.settlements.list({
        page,
        pageSize: PAGE_SIZE,
        ...group,
        ...scope,
        status: status || undefined,
      }),
  });

  /*
    ── WHOSE, HOW MUCH, AND WHERE IT GOT TO ──────────────────────────────────────────
    Eight columns - organizer, event, four amounts, status, date - were wider than the box on a
    laptop. The event and its organizer are one fact (whose money), and the gross and refunds are
    the working behind the payable figure, so they read as its detail line. The payable amount
    and what has actually been transferred stay side by side: that pair is what an operator
    compares.
  */
  const columns: Column<SettlementRow>[] = [
    {
      key: 'settlement',
      header: 'Settlement',
      render: (s) => (
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-text-primary">{s.event?.title ?? s.eventId.slice(0, 8)}</p>
          <p className="text-brand-meta text-text-secondary">
            {s.organization?.name ?? s.organizationId.slice(0, 8)}
          </p>
          <p className="text-brand-meta text-text-muted">Created {recordedAt(s.createdAt)}</p>
        </div>
      ),
    },
    /*
      Organizer earnings, not "Payable". The stored payable is written only when a provider
      transfer is released, so with automatic transfers off every row read 0 - which looked like
      nothing owed. Earnings are the organizer's share of sales less refunds and disputes; how
      much of it has been paid, and how, is on the settlement's own page.
    */
    {
      key: 'earnings',
      header: 'Organizer earnings',
      className: 'whitespace-nowrap tabular-nums',
      render: (s) => (
        <div className="space-y-1">
          <p className="font-semibold">
            {money(Math.max(0, s.grossSalesMinor - s.refundsMinor - s.disputesMinor), s.currency)}
          </p>
          {s.refundsMinor || s.disputesMinor ? (
            <p className="text-brand-meta text-text-muted">
              Sales {money(s.grossSalesMinor, s.currency)}, refunds{' '}
              {money(s.refundsMinor + s.disputesMinor, s.currency)}
            </p>
          ) : null}
        </div>
      ),
      sortable: true,
      sortValue: (s) => s.grossSalesMinor - s.refundsMinor - s.disputesMinor,
    },
    {
      key: 'transferred',
      header: 'Provider transfer',
      className: 'whitespace-nowrap tabular-nums',
      render: (s) =>
        s.transferredMinor ? (
          money(s.transferredMinor, s.currency)
        ) : (
          <span className="text-text-muted">None</span>
        ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (s) => <MoneyStatusPill entity="settlement" status={s.status} />,
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settlements"
        description="Every event's earnings, one row per event and currency. Open a row to see what buyers paid, what the organizer earns, where the money is and why. While automatic transfers are off, organizers are paid by bank transfer from Payouts."
      />
      <Card>
        <FilterBar
          filters={filters}
          statuses={STATUSES}
          statusName={(s) => moneyStatusLabel('settlement', s)}
          countryHint="Where the event took place. Dates are when the settlement was created."
        />
      </Card>

      <Card
        title="Settlements"
        action={
          data ? (
            <Badge tone="neutral">{data.meta.total.toLocaleString()} matching</Badge>
          ) : undefined
        }
      >
        <GroupedSummary
          resource="settlements"
          options={['country', 'organizer', 'event', 'currency']}
          value={group}
          status={status || undefined}
          filters={scope}
          onChange={(next) => {
            // Page 1: the page number belonged to the previous scope, and page 4 of a group with
            // two rows is an empty table that looks like "no results".
            setGroup(next);
            setPage(1);
          }}
        />
        <DataTable
          caption="Settlements"
          density="compact"
          mobile="cards"
          columns={columns}
          rows={data?.data}
          loading={isLoading}
          error={isError ? "We couldn't load settlements. Please try again." : undefined}
          onRetry={() => refetch()}
          empty={
            <EmptyState
              title="No settlements match these filters"
              hint={described ? `Nothing matches ${described}.` : undefined}
              action={
                filters.active ? (
                  <Button variant="outline" onClick={filters.clear}>
                    Clear filters
                  </Button>
                ) : undefined
              }
            />
          }
          rowKey={(s) => s.id}
          onRowClick={(s) => router.push(`/admin/settlements/${s.id}`)}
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
