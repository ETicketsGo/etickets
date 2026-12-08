'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, SlidersHorizontal, TriangleAlert } from 'lucide-react';
import {
  api,
  Badge,
  Button,
  Card,
  DataTable,
  EmptyState,
  ErrorState,
  Input,
  PageHeader,
  Pagination,
  SearchInput,
  Select,
  Skeleton,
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
import {
  OrganizerPicker,
  useFilterDescription,
  useUrlFilters,
} from '../../../components/list-filters';
import { CountryFilter } from '../../../components/country-filter';
import { CampaignBrake } from '../../../components/campaign-brake';
import { CampaignStatusPill } from '../../../components/campaign-status-pill';
import {
  PAGE_SIZES,
  SORT_WORDS,
  STATUS_ORDER,
  TYPE_ORDER,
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
  const moreSet = [
    filters.values.country,
    type,
    filters.values.from,
    filters.values.to,
    view.values.sort !== 'created' ? view.values.sort : '',
    view.values.dir !== 'desc' ? view.values.dir : '',
    view.values.size !== '25' ? view.values.size : '',
  ].filter(Boolean).length;
  const [moreOpen, setMoreOpen] = useState(moreSet > 0);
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
      className: 'min-w-[min(13rem,100%)]',
      render: (c) => (
        <div className="min-w-0 space-y-0.5">
          <Link
            href={`/admin/campaigns/${encodeURIComponent(c.id)}`}
            className="font-medium text-action-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {c.name}
          </Link>
          {/*
            The organizer under the name, a link of its own beside the campaign's: the row has no
            click handler, so the two are siblings, never one control inside another.
          */}
          <p className="text-brand-meta text-text-secondary">
            <Link
              href={`/admin/organizers/${encodeURIComponent(c.organizationId)}`}
              className="underline underline-offset-2 hover:text-action-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {c.organizationName ?? 'Organizer not found'}
            </Link>
            {' · '}
            {c.organizationCountry
              ? countryLabelOf(c.organizationCountry) || c.organizationCountry
              : 'Country not set'}
          </p>
          <p className="text-brand-meta text-text-muted">{typeLabel(c.templateKey)}</p>
          <TestMailNote stats={c.stats} />
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (c) => (
        <div className="space-y-1">
          <CampaignStatusPill status={c.status} />
          {c.pausedReason && (
            <p className="max-w-[14rem] text-brand-meta text-text-secondary">
              {pausedReasonText(c.pausedReason)}
            </p>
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
          <div>
            <p className="text-brand-meta text-text-muted">{w.label}</p>
            {/* Date, then time: each kept whole, so a narrow column never splits "27 Oct 2026". */}
            {recordedAt(w.at)
              .split(/,\s(?=\d{1,2}:)/)
              .map((part) => (
                <p key={part} className="whitespace-nowrap text-text-secondary">
                  {part}
                </p>
              ))}
          </div>
        );
      },
    },
    {
      /*
        Delivery in one cell: what reached people, then what went wrong, on a second line. The
        four separate number columns made the table scroll sideways on a laptop; every figure is
        still here, and on the campaign's own page.
      */
      key: 'delivery',
      header: 'Delivery',
      className: 'min-w-[11rem]',
      render: (c) => (
        <div className="space-y-0.5 tabular-nums">
          <p className="text-text-primary">
            {n(c.stats.delivered)} of {n(c.stats.sent)} delivered
          </p>
          <p className="text-brand-meta text-text-secondary">{n(c.stats.recipients)} recipients</p>
          <p className="text-brand-meta text-text-muted">
            {[
              `${n(c.stats.bounced)} bounced`,
              `${n(c.stats.complained)} complaints`,
              `${n(c.stats.unsubscribed)} unsubscribed`,
              `${n(c.stats.uniqueClicks)} clicked`,
            ].join(' · ')}
          </p>
        </div>
      ),
    },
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

      {/* Where every campaign stands, one line; a status is one press away. */}
      <StatusPills
        data={overview.data}
        loading={overview.isLoading}
        error={overview.isError}
        onRetry={() => overview.refetch()}
        value={status}
        onChange={(v) => filters.set({ status: v })}
      />

      <DeliverySummary
        overview={overview.data}
        health={health.data}
        loading={health.isLoading || overview.isLoading}
        error={health.isError}
        onRetry={() => health.refetch()}
      />

      <Card>
        <div className="space-y-3">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[16rem] flex-[2_1_18rem]">
              <SearchInput
                value={q}
                onChange={setQ}
                onSubmit={() => filters.set({ q: q.trim() })}
                placeholder="Search campaign name, subject or organizer"
              />
            </div>
            <div className="min-w-[14rem] flex-[1_1_14rem]">
              <OrganizerPicker
                value={filters.values.organizationId || undefined}
                onChange={(id) => filters.set({ organizationId: id })}
              />
            </div>
            <Button
              variant="outline"
              aria-expanded={moreOpen}
              aria-controls="campaign-more-filters"
              onClick={() => setMoreOpen((o) => !o)}
            >
              <SlidersHorizontal className="h-4 w-4" aria-hidden />
              More filters{moreSet > 0 ? ` (${moreSet})` : ''}
            </Button>
            {(filters.active || view.active) && (
              <Button
                variant="ghost"
                onClick={() => {
                  clearAll();
                  view.clear();
                }}
              >
                Clear filters
              </Button>
            )}
          </div>
          {moreOpen && (
            <div
              id="campaign-more-filters"
              className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-2 lg:grid-cols-4"
            >
              <CountryFilter
                label="Organizer country"
                value={filters.values.country || undefined}
                onChange={(code) => filters.set({ country: code })}
              />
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
              <Input
                label="From (UTC)"
                type="date"
                value={filters.values.from}
                max={filters.values.to || undefined}
                onChange={(e) => filters.set({ from: e.target.value })}
              />
              <Input
                label="To (UTC)"
                type="date"
                value={filters.values.to}
                min={filters.values.from || undefined}
                onChange={(e) => filters.set({ to: e.target.value })}
                error={filters.invalidWindow ? 'The end date is before the start date.' : undefined}
              />
              <Select
                label="Sort by"
                value={sort}
                onChange={(e) => view.set({ sort: e.target.value })}
              >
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
              <p className="self-end text-brand-meta text-text-muted">
                Dates are whole UTC days, both included: when a campaign started, else when it is
                scheduled for, else when it was created.
              </p>
            </div>
          )}
        </div>
      </Card>

      <Card
        title="Campaigns"
        action={list.data ? <Badge tone="neutral">{n(list.data.total)} matching</Badge> : undefined}
      >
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
            <p className="text-center text-brand-meta text-text-muted">
              Showing {n(Math.min((list.data.page - 1) * list.data.pageSize + 1, list.data.total))}{' '}
              to {n(Math.min(list.data.page * list.data.pageSize, list.data.total))} of{' '}
              {n(list.data.total)}
            </p>
          </div>
        )}
        <p className="mt-4 text-brand-meta text-text-muted">
          Clicked counts people who opened a link at least once.
        </p>
      </Card>
    </div>
  );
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
    <p className="flex flex-wrap items-center gap-1.5 text-brand-meta text-text-secondary">
      <Badge tone="info">{test === stats.sent ? 'Test mail only' : 'Some test mail'}</Badge>
      <span>{parts.join(', ')}</span>
    </p>
  );
}

/**
 * Every status with campaigns in it (and the ones an operator looks for even at zero), as one
 * row of pills that filter the list - in place of a grid of cards that only counted.
 */
const ALWAYS_SHOWN: CampaignStatus[] = ['SCHEDULED', 'SENDING', 'COMPLETED', 'FAILED', 'PAUSED'];
function StatusPills({
  data,
  loading,
  error,
  onRetry,
  value,
  onChange,
}: {
  data: AdminCampaignOverview | undefined;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  value: string;
  onChange: (status: string) => void;
}) {
  if (loading) return <Skeleton className="h-9 w-full" />;
  if (error || !data) {
    return <ErrorState message="We could not load the campaign counts." onRetry={onRetry} />;
  }
  const pills: { value: string; label: string; count: number }[] = [
    { value: '', label: 'All', count: data.campaigns.total },
    ...STATUS_ORDER.filter(
      (s) => ALWAYS_SHOWN.includes(s) || (data.campaigns.byStatus[s] ?? 0) > 0,
    ).map((s) => ({ value: s, label: statusLabel(s), count: data.campaigns.byStatus[s] ?? 0 })),
  ];
  return (
    <div role="radiogroup" aria-label="Campaign status" className="flex flex-wrap gap-2">
      {pills.map((p) => (
        <button
          key={p.label}
          type="button"
          role="radio"
          aria-checked={value === p.value}
          onClick={() => onChange(p.value)}
          className={`rounded-full border px-3 py-1 text-brand-ui font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
            value === p.value
              ? 'border-action-primary bg-tint-primary text-action-primary'
              : 'border-border text-text-secondary hover:bg-background-subtle'
          }`}
        >
          {p.label}
          <span className="ml-1.5 text-brand-label tabular-nums text-text-muted">{n(p.count)}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * The mail itself in two lines - real mail through Amazon SES, and test mail to the SES
 * simulator, never added together - with the full sending-health detail folded underneath.
 * Warnings are about real mail only, and are shown open.
 */
function DeliverySummary({
  overview,
  health,
  loading,
  error,
  onRetry,
}: {
  overview: AdminCampaignOverview | undefined;
  health: CampaignSendingHealth | undefined;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
}) {
  if (loading) return <Skeleton className="h-24 w-full" />;
  if (error || !overview || !health) {
    return <ErrorState message="We could not load sending health." onRetry={onRetry} />;
  }
  const warnings = healthWarnings(health);
  const line = (e: AdminCampaignOverview['emails']['SES']) =>
    [
      `${n(e.sent)} sent`,
      `${n(e.delivered)} delivered`,
      `${n(e.bounced)} bounced`,
      `${n(e.complained)} complaints`,
      `${n(e.unsubscribed)} unsubscribed`,
    ].join(' · ');
  return (
    <Card>
      <div className="space-y-3">
        {warnings.length > 0 && (
          <div
            role="alert"
            className="space-y-1 rounded-lg border border-status-error/40 bg-tint-error p-3"
          >
            {warnings.map((w) => (
              <p key={w} className="flex gap-2 text-brand-ui text-status-error">
                <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                <span>{w}</span>
              </p>
            ))}
          </div>
        )}
        <dl className="grid grid-cols-1 gap-2 text-brand-ui sm:grid-cols-[12rem_minmax(0,1fr)]">
          <dt className="font-medium text-text-primary">Real mail (Amazon SES)</dt>
          <dd className="tabular-nums text-text-secondary">{line(overview.emails.SES)}</dd>
          <dt className="font-medium text-text-primary">Test mail (SES simulator)</dt>
          <dd className="tabular-nums text-text-secondary">
            {line(overview.emails.SIMULATOR)}
            <span className="block text-brand-meta text-text-muted">
              Simulator addresses bounce and complain on purpose. SES does not count them, so they
              never raise a warning here.
            </span>
          </dd>
        </dl>
        <details className="group rounded-md border border-border px-3 py-2">
          <summary className="flex cursor-pointer list-none items-center gap-2 text-brand-ui font-medium text-text-primary">
            <ChevronDown
              className="h-4 w-4 text-text-muted transition-transform group-open:rotate-180"
              aria-hidden
            />
            Sending health: bounce and complaint rates, last 7 and 30 days
          </summary>
          <div className="mt-3">
            <HealthBody h={health} />
          </div>
        </details>
        <p className="text-brand-meta text-text-muted">
          All organizers, all time. Sent means the email provider accepted the message. Opens are
          not tracked.
          {overview.emails.LOG.sent > 0
            ? ` ${n(overview.emails.LOG.sent)} more went only to a test log and were delivered nowhere.`
            : ''}
        </p>
      </div>
    </Card>
  );
}

function HealthBody({ h }: { h: CampaignSendingHealth }) {
  const simAny = h.simulator.some((w) => w.accepted > 0);
  return (
    <div className="space-y-5">
      <div>
        <h3 className="text-brand-ui font-semibold text-text-primary">
          Real mail through Amazon SES
        </h3>
        <p className="text-brand-meta text-text-muted">
          Emails to real mailboxes. These are the rates SES judges the account by.
        </p>
        <div className="mt-2 grid gap-3 grid-cols-1 sm:grid-cols-2">
          {[7, 30].map((days) => (
            <WindowBox key={days} w={windowOf(h.real, days)} days={days} h={h} warn />
          ))}
        </div>
      </div>
      <div>
        <h3 className="text-brand-ui font-semibold text-text-primary">
          SES mailbox simulator (test mail)
        </h3>
        <p className="text-brand-meta text-text-muted">
          Test sends to simulator addresses such as bounce@ and complaint@, which bounce and
          complain on purpose. SES does not count them toward the account, so they never warn here.
        </p>
        {simAny ? (
          <div className="mt-2 grid gap-3 grid-cols-1 sm:grid-cols-2">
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
          <p className="mt-2 text-brand-ui text-text-secondary">
            No simulator mail in the last 30 days.
          </p>
        )}
      </div>
      <div className="space-y-1 text-brand-meta text-text-muted">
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
      <p className="text-brand-meta text-text-secondary">Last {days} days</p>
      <p className="mt-1 text-brand-ui font-medium text-text-primary">
        {n(accepted)} emails accepted
      </p>
      {!w || accepted === 0 ? (
        <p className="text-brand-ui text-text-secondary">Nothing sent, so no rate.</p>
      ) : (
        <dl className="mt-1 space-y-0.5 text-brand-ui">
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
        <p className="mt-1 text-brand-meta text-text-muted">
          Small sample: one email moves these rates a lot.
        </p>
      )}
    </div>
  );
}
