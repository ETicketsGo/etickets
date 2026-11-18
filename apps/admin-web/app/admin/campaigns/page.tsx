'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import {
  api,
  Badge,
  Button,
  Card,
  DataTable,
  EmptyState,
  ErrorState,
  PageHeader,
  Pagination,
  SearchInput,
  Select,
  Skeleton,
  StatCard,
  countryLabelOf,
  recordedAt,
  type AdminCampaignOverview,
  type AdminCampaignRow,
  type AdminCampaignSort,
  type CampaignHealthWindow,
  type CampaignSendingHealth,
  type CampaignStatus,
  type CampaignTemplateKey,
  type Column,
} from '@eticketsgo/web-kit';
import { FilterBar, useFilterDescription, useUrlFilters } from '../../../components/list-filters';
import { CampaignBrake } from '../../../components/campaign-brake';
import { CampaignStatusPill } from '../../../components/campaign-status-pill';
import {
  PAGE_SIZES,
  SORT_WORDS,
  STATUS_CARDS,
  STATUS_ORDER,
  TYPE_ORDER,
  countOf,
  healthWarnings,
  levelOf,
  pausedReasonText,
  pct,
  rateText,
  statusLabel,
  typeLabel,
  whenOf,
  windowOf,
} from '../../../lib/campaigns';

const FILTER_KEYS = ['q', 'country', 'organizationId', 'status', 'type', 'from', 'to'] as const;
const VIEW_KEYS = ['sort', 'dir', 'size'] as const;
const VIEW_DEFAULTS = { sort: 'created', dir: 'desc', size: '25' };
const n = (v: number) => v.toLocaleString('en-US');

/**
 * Organizer email campaigns across the platform: how many there are and where they stand, what
 * happened to the mail, the bounce and complaint rates Amazon SES judges the account by, and a
 * brake.
 *
 * ── REAL MAIL AND TEST MAIL ARE NEVER ONE NUMBER ───────────────────────────────────
 * QA showed "bounce rate 4.35%, complaint rate 4.35%" in red. Every one of those 69 emails went
 * to the SES mailbox simulator, whose bounce@ and complaint@ addresses bounce and complain on
 * purpose. AWS does not count simulator mail in the account's metrics, so the page no longer
 * does either: real mail and simulator mail are shown apart, and only real mail can warn.
 *
 * ── EVERY FILTER IS ANSWERED BY THE DATABASE ───────────────────────────────────────
 * Search, filters, sort and page size live in the URL (a view can be sent to a colleague) and
 * are sent to the API, so page 1 is the first page of every matching campaign, not a filter over
 * the newest twenty-five.
 *
 * Read-only for ORGANIZER_READ. Pausing (and lifting a staff pause) needs ORGANIZER_REVIEW and
 * a fresh second factor, and is audited. No recipient or address is ever shown: the API does not
 * return one.
 */
export default function AdminCampaignsPage() {
  const filters = useUrlFilters(FILTER_KEYS);
  const view = useUrlFilters(VIEW_KEYS, VIEW_DEFAULTS);
  const { q: applied, status, type } = filters.values;
  const [q, setQ] = useState(applied);
  const [page, setPage] = useState(1);
  const pageSize = (PAGE_SIZES as readonly number[]).includes(Number(view.values.size))
    ? Number(view.values.size)
    : 25;
  const sort = (
    Object.keys(SORT_WORDS).includes(view.values.sort) ? view.values.sort : 'created'
  ) as AdminCampaignSort;
  const dir = view.values.dir === 'asc' ? 'asc' : 'desc';
  const described = useFilterDescription(
    filters.values,
    [{ name: 'Type', value: type ? typeLabel(type) : undefined }],
    applied,
  );
  const clearAll = () => {
    setQ('');
    filters.clear();
  };

  // A new question starts on page 1: page 4 of a narrower list is an empty table.
  useEffect(() => setPage(1), [filters.signature, view.signature]);
  // The box follows the URL (the back button, a shared link, "Clear filters").
  useEffect(() => setQ(applied), [applied]);

  const overview = useQuery({
    queryKey: ['admin', 'campaigns', 'overview'],
    queryFn: () => api.admin.campaigns.overview(),
  });
  const health = useQuery({
    queryKey: ['admin', 'campaigns', 'health'],
    queryFn: () => api.admin.campaigns.health(),
  });
  const list = useQuery({
    queryKey: ['admin', 'campaigns', 'list', filters.signature, view.signature, page],
    enabled: !filters.invalidWindow,
    queryFn: () =>
      api.admin.campaigns.list({
        q: applied || undefined,
        status: (status || undefined) as CampaignStatus | undefined,
        organizationId: filters.values.organizationId || undefined,
        country: filters.values.country || undefined,
        type: (type || undefined) as CampaignTemplateKey | undefined,
        from: filters.values.from || undefined,
        to: filters.values.to || undefined,
        sort,
        dir,
        page,
        pageSize,
      }),
  });

  /*
    The first column is a real link to the campaign and the row has no click handler of its own,
    so the organizer link and the brake beside it are siblings, never controls inside a control
    (the accessibility sweep fails on nested-interactive).
  */
  const columns: Column<AdminCampaignRow>[] = [
    {
      key: 'campaign',
      header: 'Campaign',
      className: 'min-w-[14rem]',
      render: (c) => (
        <div className="min-w-0 space-y-0.5">
          <Link
            href={`/admin/campaigns/${encodeURIComponent(c.id)}`}
            className="font-medium text-action-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {c.name}
          </Link>
          <p className="text-caption text-text-muted">{typeLabel(c.templateKey)}</p>
          <TestMailNote stats={c.stats} />
        </div>
      ),
    },
    {
      key: 'organizer',
      header: 'Organizer',
      className: 'min-w-[9rem]',
      render: (c) => (
        <Link
          href={`/admin/organizers/${encodeURIComponent(c.organizationId)}`}
          className="text-text-primary underline underline-offset-2 hover:text-action-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {c.organizationName ?? 'Organizer not found'}
        </Link>
      ),
    },
    {
      key: 'country',
      header: 'Country',
      render: (c) =>
        c.organizationCountry
          ? countryLabelOf(c.organizationCountry) || c.organizationCountry
          : 'Not set',
    },
    {
      key: 'status',
      header: 'Status',
      render: (c) => (
        <div className="space-y-1">
          <CampaignStatusPill status={c.status} />
          {c.pausedReason && (
            <p className="text-caption text-text-secondary">{pausedReasonText(c.pausedReason)}</p>
          )}
        </div>
      ),
    },
    {
      key: 'when',
      header: 'When',
      render: (c) => {
        const w = whenOf(c);
        return (
          <div className="whitespace-nowrap">
            <p className="text-caption text-text-muted">{w.label}</p>
            <p className="text-text-secondary">{recordedAt(w.at)}</p>
          </div>
        );
      },
    },
    numberColumn('recipients', 'Recipients', (c) => c.stats.recipients),
    numberColumn('sent', 'Sent', (c) => c.stats.sent),
    numberColumn('delivered', 'Delivered', (c) => c.stats.delivered),
    numberColumn('bounced', 'Bounced', (c) => c.stats.bounced),
    numberColumn('complained', 'Complaints', (c) => c.stats.complained),
    numberColumn('unsubscribed', 'Unsubscribed', (c) => c.stats.unsubscribed),
    numberColumn('clicks', 'Clicked', (c) => c.stats.uniqueClicks),
    {
      key: 'actions',
      /*
        The hidden words sit in a positioned span. `sr-only` is absolutely positioned, and with no
        positioned ancestor inside the table's scroll box it escaped the box and made the whole
        page scroll sideways once the table was wider than the screen.
      */
      header: (
        <span className="relative">
          <span className="sr-only">Actions</span>
        </span>
      ),
      mobileLabel: 'Actions',
      render: (c) => <CampaignBrake campaign={c} onChanged={() => void list.refetch()} />,
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Email campaigns"
        description="Organizer campaigns sent under the ETicketsGo name. Counts only: no recipient is ever shown."
      />

      <OverviewCards
        data={overview.data}
        loading={overview.isLoading}
        error={overview.isError}
        onRetry={() => overview.refetch()}
      />

      <Card title="Sending health">
        {health.isLoading ? (
          <Skeleton className="h-24 w-full" />
        ) : health.isError || !health.data ? (
          <ErrorState
            message="We could not load sending health."
            onRetry={() => health.refetch()}
          />
        ) : (
          <HealthBody h={health.data} />
        )}
      </Card>

      <Card>
        <div className="space-y-4">
          <SearchInput
            value={q}
            onChange={setQ}
            onSubmit={() => filters.set({ q: q.trim() })}
            placeholder="Search campaign name, subject or organizer"
          />
          <FilterBar
            filters={{ ...filters, clear: clearAll }}
            statuses={STATUS_ORDER}
            statusName={statusLabel}
            countryHint="Where the organizer is registered."
            show={{ organizer: true, event: false }}
          >
            <Select
              label="Type"
              value={type}
              onChange={(e) => filters.set({ type: e.target.value })}
            >
              <option value="">Every type</option>
              {TYPE_ORDER.map((t) => (
                <option key={t} value={t}>
                  {typeLabel(t)}
                </option>
              ))}
            </Select>
          </FilterBar>
          <p className="text-caption text-text-muted">
            The date is when a campaign started, else when it is scheduled for, else when it was
            created.
          </p>
        </div>
      </Card>

      <Card
        title="Campaigns"
        action={list.data ? <Badge tone="neutral">{n(list.data.total)} matching</Badge> : undefined}
      >
        <div className="mb-4 grid gap-3 sm:grid-cols-3">
          <Select label="Sort by" value={sort} onChange={(e) => view.set({ sort: e.target.value })}>
            {Object.entries(SORT_WORDS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </Select>
          <Select label="Order" value={dir} onChange={(e) => view.set({ dir: e.target.value })}>
            <option value="desc">
              {sort === 'name' || sort === 'status' ? 'Z to A' : 'Newest first'}
            </option>
            <option value="asc">
              {sort === 'name' || sort === 'status' ? 'A to Z' : 'Oldest first'}
            </option>
          </Select>
          <Select
            label="Rows per page"
            value={String(pageSize)}
            onChange={(e) => view.set({ size: e.target.value })}
          >
            {PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </Select>
        </div>
        <DataTable
          caption="Email campaigns"
          density="compact"
          mobile="cards"
          columns={columns}
          rows={filters.invalidWindow ? [] : list.data?.items}
          loading={list.isLoading && !filters.invalidWindow}
          error={list.isError ? 'We could not load campaigns. Please try again.' : undefined}
          onRetry={() => list.refetch()}
          rowKey={(c) => c.id}
          empty={
            <EmptyState
              title={filters.active ? 'No campaign matches' : 'No campaigns yet'}
              hint={
                filters.invalidWindow
                  ? 'The end date is before the start date.'
                  : described
                    ? `Nothing matches ${described}.`
                    : 'Campaigns appear here once an organizer creates one.'
              }
              action={
                filters.active ? (
                  <Button variant="outline" onClick={clearAll}>
                    Clear filters
                  </Button>
                ) : undefined
              }
            />
          }
        />
        {list.data && list.data.total > 0 && (
          <div className="mt-4 space-y-2">
            <Pagination
              page={list.data.page}
              totalPages={list.data.totalPages}
              onChange={setPage}
            />
            <p className="text-center text-caption text-text-muted">
              Showing {n(Math.min((list.data.page - 1) * list.data.pageSize + 1, list.data.total))}{' '}
              to {n(Math.min(list.data.page * list.data.pageSize, list.data.total))} of{' '}
              {n(list.data.total)}
            </p>
          </div>
        )}
        <p className="mt-4 text-caption text-text-muted">
          Sent means the email provider accepted the message. Clicked counts people who opened a
          link at least once. Opens are not tracked.
        </p>
      </Card>
    </div>
  );
}

function numberColumn(
  key: string,
  header: string,
  value: (c: AdminCampaignRow) => number,
): Column<AdminCampaignRow> {
  return {
    key,
    header,
    className: 'whitespace-nowrap text-right tabular-nums',
    render: (c) => n(value(c)),
  };
}

/** Says when a campaign's mail went to test addresses or nowhere, so its counts are read right. */
function TestMailNote({ stats }: { stats: AdminCampaignRow['stats'] }) {
  const test = stats.simulatorSent + stats.logSent;
  if (stats.sent === 0 || test === 0) return null;
  const parts = [
    stats.simulatorSent ? `${n(stats.simulatorSent)} to the SES simulator` : null,
    stats.logSent ? `${n(stats.logSent)} to the test log` : null,
  ].filter(Boolean);
  return (
    <p className="flex flex-wrap items-center gap-1.5 text-caption text-text-secondary">
      <Badge tone="info">{test === stats.sent ? 'Test mail only' : 'Some test mail'}</Badge>
      <span>{parts.join(', ')}</span>
    </p>
  );
}

function OverviewCards({
  data,
  loading,
  error,
  onRetry,
}: {
  data: AdminCampaignOverview | undefined;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
}) {
  if (loading) return <Skeleton className="h-40 w-full" />;
  if (error || !data) {
    return <ErrorState message="We could not load the campaign overview." onRetry={onRetry} />;
  }
  const real = data.emails.SES;
  const sim = data.emails.SIMULATOR;
  const emails: { label: string; real: number; sim: number }[] = [
    { label: 'Emails sent', real: real.sent, sim: sim.sent },
    { label: 'Delivered', real: real.delivered, sim: sim.delivered },
    { label: 'Bounced', real: real.bounced, sim: sim.bounced },
    { label: 'Complaints', real: real.complained, sim: sim.complained },
    { label: 'Unsubscribed', real: real.unsubscribed, sim: sim.unsubscribed },
  ];
  return (
    <section aria-labelledby="campaign-overview" className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 id="campaign-overview" className="text-title font-semibold text-text-primary">
          Overview
        </h2>
        <p className="text-caption text-text-muted">All organizers, all time</p>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard density="compact" label="Campaigns" value={n(data.campaigns.total)} />
        {STATUS_CARDS.map((card) => (
          <StatCard
            key={card.label}
            density="compact"
            label={card.label}
            value={n(countOf(data.campaigns.byStatus, card.statuses))}
            href={
              card.statuses.length === 1 ? `/admin/campaigns?status=${card.statuses[0]}` : undefined
            }
          />
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {emails.map((e) => (
          <StatCard
            key={e.label}
            density="compact"
            label={`${e.label}, real mail`}
            value={n(e.real)}
            hint={`Plus ${n(e.sim)} to the SES simulator (test mail)`}
          />
        ))}
      </div>
      {data.emails.LOG.sent > 0 && (
        <p className="text-caption text-text-muted">
          {n(data.emails.LOG.sent)} more emails went only to the test log of a test environment and
          were delivered nowhere. They are not counted above.
        </p>
      )}
    </section>
  );
}

function HealthBody({ h }: { h: CampaignSendingHealth }) {
  const warnings = healthWarnings(h);
  const simAny = h.simulator.some((w) => w.accepted > 0);
  return (
    <div className="space-y-5">
      {warnings.length > 0 && (
        <div
          role="alert"
          className="space-y-1 rounded-lg border border-status-error/40 bg-tint-error p-4"
        >
          {warnings.map((w) => (
            <p key={w} className="flex gap-2 text-ui text-status-error">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>{w}</span>
            </p>
          ))}
        </div>
      )}
      <div>
        <h3 className="text-ui font-semibold text-text-primary">Real mail through Amazon SES</h3>
        <p className="text-caption text-text-muted">
          Emails to real mailboxes. These are the rates SES judges the account by.
        </p>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          {[7, 30].map((days) => (
            <WindowBox key={days} w={windowOf(h.real, days)} days={days} h={h} warn />
          ))}
        </div>
      </div>
      <div>
        <h3 className="text-ui font-semibold text-text-primary">
          SES mailbox simulator (test mail)
        </h3>
        <p className="text-caption text-text-muted">
          Test sends to simulator addresses such as bounce@ and complaint@, which bounce and
          complain on purpose. SES does not count them toward the account, so they never warn here.
        </p>
        {simAny ? (
          <div className="mt-2 grid gap-3 sm:grid-cols-2">
            {[7, 30].map((days) => (
              <WindowBox
                key={days}
                w={windowOf(h.simulator, days)}
                days={days}
                h={h}
                warn={false}
              />
            ))}
          </div>
        ) : (
          <p className="mt-2 text-ui text-text-secondary">No simulator mail in the last 30 days.</p>
        )}
      </div>
      <div className="space-y-1 text-caption text-text-muted">
        <p>
          Each rate is out of the emails SES accepted in that window. Hard bounces are permanent
          ones, which is what SES counts; temporary bounces are shown beside them.
        </p>
        <p>
          SES reviews an account at about {pct(h.thresholds.bounceReview)} hard bounces or{' '}
          {pct(h.thresholds.complaintReview)} complaints, and may pause its sending at{' '}
          {pct(h.thresholds.bouncePause)} or {pct(h.thresholds.complaintPause)}. SES measures the
          whole account, ticket emails included, over its own recent volume, so its figures can
          differ from these. The SES console has the account&apos;s own numbers.
        </p>
        <p>{n(h.campaignsInFlight)} campaigns are starting or sending now.</p>
      </div>
    </div>
  );
}

function WindowBox({
  w,
  days,
  h,
  warn,
}: {
  w: CampaignHealthWindow | undefined;
  days: number;
  h: CampaignSendingHealth;
  warn: boolean;
}) {
  const accepted = w?.accepted ?? 0;
  const bounce = levelOf(
    w?.hardBounceRate ?? null,
    h.thresholds.bounceReview,
    h.thresholds.bouncePause,
  );
  const complaint = levelOf(
    w?.complaintRate ?? null,
    h.thresholds.complaintReview,
    h.thresholds.complaintPause,
  );
  const high = (l: string) => warn && (l === 'review' || l === 'pause');
  return (
    <div className="rounded-lg border border-border p-4">
      <p className="text-caption text-text-secondary">Last {days} days</p>
      <p className="mt-1 text-ui font-medium text-text-primary">{n(accepted)} emails accepted</p>
      {!w || accepted === 0 ? (
        <p className="text-ui text-text-secondary">Nothing sent, so no rate.</p>
      ) : (
        <dl className="mt-1 space-y-0.5 text-ui">
          <div className="flex flex-wrap justify-between gap-x-3">
            <dt className="text-text-secondary">Hard bounces</dt>
            <dd className={high(bounce) ? 'font-semibold text-status-error' : 'text-text-primary'}>
              {rateText(w.hardBounced, accepted)}
              {high(bounce) && <span className="sr-only"> (at or over the SES level)</span>}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-3">
            <dt className="text-text-secondary">Temporary bounces</dt>
            <dd className="text-text-primary">{rateText(w.softBounced, accepted)}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-3">
            <dt className="text-text-secondary">Complaints</dt>
            <dd
              className={high(complaint) ? 'font-semibold text-status-error' : 'text-text-primary'}
            >
              {rateText(w.complained, accepted)}
              {high(complaint) && <span className="sr-only"> (at or over the SES level)</span>}
            </dd>
          </div>
        </dl>
      )}
      {warn && accepted > 0 && accepted < h.smallSample && (
        <p className="mt-1 text-caption text-text-muted">
          Small sample: one email moves these rates a lot.
        </p>
      )}
    </div>
  );
}
