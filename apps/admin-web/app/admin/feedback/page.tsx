'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { LifeBuoy, MessageSquareHeart, Star, Trash2, CalendarX } from 'lucide-react';
import {
  ACCOUNT_DELETION_REASON_LABELS,
  EVENT_CHANGE_ACTION_LABELS,
  EVENT_CHANGE_REASON_LABELS,
  api,
  Card,
  DataTable,
  EmptyState,
  ErrorState,
  PageHeader,
  SegmentedControl,
  Skeleton,
  StatCard,
  dateOnly,
  reasonLabel,
  type Column,
  type FeedbackDashboard,
  type ReasonCount,
} from '@eticketsgo/web-kit';

/**
 * Feedback: ratings, what organizers and leavers tell us, and support traffic, for one date
 * range. Read only. Comments carry no names. Test events are left out.
 */

const PRESETS = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '12 months' },
] as const;
type Preset = (typeof PRESETS)[number]['value'];

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

/** KIND_NAME as "Kind name". */
function words(code: string): string {
  const s = code.toLowerCase().replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

type LowestRow = FeedbackDashboard['ratings']['lowestRated'][number];
type TrendRow = FeedbackDashboard['trend'][number];

const LOWEST_COLUMNS: Column<LowestRow>[] = [
  {
    key: 'event',
    header: 'Event',
    render: (r) => <span className="break-words [overflow-wrap:anywhere]">{r.title}</span>,
  },
  { key: 'org', header: 'Organizer', render: (r) => r.organizationName },
  {
    key: 'avg',
    header: 'Average',
    render: (r) => <span className="font-semibold tabular-nums">{r.average.toFixed(1)} / 5</span>,
  },
  {
    key: 'count',
    header: 'Ratings',
    render: (r) => <span className="tabular-nums">{r.count}</span>,
  },
];

const TREND_COLUMNS: Column<TrendRow>[] = [
  { key: 'week', header: 'Week of', render: (r) => dateOnly(r.week) },
  {
    key: 'ratings',
    header: 'Ratings',
    render: (r) => (
      <span className="tabular-nums">
        {r.ratings}
        {r.average === null ? '' : ` (avg ${r.average.toFixed(1)})`}
      </span>
    ),
  },
  {
    key: 'del',
    header: 'Account deletions',
    render: (r) => <span className="tabular-nums">{r.deletions}</span>,
  },
  {
    key: 'chg',
    header: 'Event changes',
    render: (r) => <span className="tabular-nums">{r.eventChanges}</span>,
  },
  {
    key: 'sup',
    header: 'Support',
    render: (r) => <span className="tabular-nums">{r.support}</span>,
  },
];

/** A ranked list with a simple bar per reason, most common first. */
function ReasonList({
  rows,
  labels,
  testId,
}: {
  rows: ReasonCount[];
  labels: Record<string, string>;
  testId: string;
}) {
  if (rows.length === 0) {
    return <EmptyState title="Nothing in this period" hint="No reasons were given." />;
  }
  const top = Math.max(...rows.map((r) => r.count), 1);
  return (
    <ol className="space-y-3" data-testid={testId}>
      {rows.map((r) => (
        <li key={r.reason}>
          <div className="flex items-baseline justify-between gap-3 text-brand-ui">
            <span className="text-text-primary">{reasonLabel(labels, r.reason)}</span>
            <span className="font-semibold tabular-nums text-text-primary">{r.count}</span>
          </div>
          <div className="mt-1 h-2 rounded-full bg-background-subtle" aria-hidden>
            <div
              className="h-2 rounded-full bg-action-primary"
              style={{ width: `${Math.max(4, Math.round((r.count / top) * 100))}%` }}
            />
          </div>
        </li>
      ))}
    </ol>
  );
}

function CommentList({
  items,
}: {
  items: { key: string; heading: string; when: string; text: string }[];
}) {
  if (items.length === 0) {
    return <EmptyState title="No comments in this period" hint="Comments are optional." />;
  }
  return (
    <ul className="divide-y divide-border">
      {items.map((c) => (
        <li key={c.key} className="py-3 first:pt-0 last:pb-0">
          <p className="text-brand-meta text-text-muted">
            {c.heading} - {dateOnly(c.when)}
          </p>
          <p className="mt-0.5 whitespace-pre-line break-words text-brand-ui text-text-primary [overflow-wrap:anywhere]">
            {c.text}
          </p>
        </li>
      ))}
    </ul>
  );
}

export default function FeedbackPage() {
  const [preset, setPreset] = useState<Preset>('90');
  const q = useQuery({
    queryKey: ['admin-feedback-dashboard', preset],
    queryFn: () => api.retention.adminFeedbackDashboard({ from: isoDaysAgo(Number(preset)) }),
  });
  const d = q.data;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Feedback"
        description="Ratings, what people tell us when they leave or change an event, and support traffic. Test events are left out."
      />

      <div className="flex flex-wrap items-end justify-between gap-4">
        <h2 className="font-brand-display text-brand-d3 text-text-primary">Last {preset} days</h2>
        <SegmentedControl
          label="Date range, counting back from today"
          options={PRESETS.map((x) => ({ value: x.value, label: x.label }))}
          value={preset}
          onChange={(v) => setPreset(v as Preset)}
        />
      </div>

      {q.isError ? (
        <ErrorState message="We could not load the feedback." onRetry={() => q.refetch()} />
      ) : !d ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <>
          <div
            className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-5"
            data-testid="feedback-figures"
          >
            <StatCard
              label="Average event rating"
              value={d.ratings.average === null ? '-' : d.ratings.average.toFixed(1)}
              icon={Star}
              hint={`out of 5, from ${d.ratings.count} ratings`}
            />
            <StatCard
              label="Organizer NPS"
              value={d.platform.nps === null ? '-' : d.platform.nps}
              icon={MessageSquareHeart}
              hint={`${d.platform.answered} answers, ${d.platform.dismissed} closed without answering`}
            />
            <StatCard
              label="Accounts deleted"
              value={d.accountDeletions.total}
              icon={Trash2}
              hint={`${d.accountDeletions.byAudience.CUSTOMER} customers, ${d.accountDeletions.byAudience.ORGANIZER} organizers`}
            />
            <StatCard
              label="Event changes"
              value={d.eventChanges.total}
              icon={CalendarX}
              hint={`${d.eventChanges.byAction.CANCEL} cancelled, ${d.eventChanges.byAction.DELETE} deleted, ${d.eventChanges.byAction.PAUSE} paused`}
            />
            <StatCard
              label="Open support"
              value={d.support.open}
              icon={LifeBuoy}
              hint={`${d.support.total} received in this period`}
            />
          </div>

          <Card title="Lowest-rated events">
            {d.ratings.lowestRated.length === 0 ? (
              <EmptyState
                title="No event has enough ratings yet"
                hint={`An event needs at least ${d.ratings.lowestRatedMinCount} ratings to be listed.`}
              />
            ) : (
              <DataTable
                columns={LOWEST_COLUMNS}
                rows={d.ratings.lowestRated}
                rowKey={(r) => r.eventId}
              />
            )}
          </Card>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <Card title="Why people delete their account">
              <ReasonList
                rows={d.accountDeletions.reasons}
                labels={ACCOUNT_DELETION_REASON_LABELS}
                testId="deletion-reasons"
              />
            </Card>
            <Card title="Why organizers cancel, delete or pause events">
              <ReasonList
                rows={d.eventChanges.reasons}
                labels={EVENT_CHANGE_REASON_LABELS}
                testId="event-change-reasons"
              />
            </Card>
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <Card title="Latest comments from people who left">
              <CommentList
                items={d.accountDeletions.comments.map((c, i) => ({
                  key: `${c.day}-${i}`,
                  heading: `${c.audience === 'ORGANIZER' ? 'Organizer' : 'Customer'}, ${reasonLabel(ACCOUNT_DELETION_REASON_LABELS, c.reason)}`,
                  when: c.day,
                  text: c.comment,
                }))}
              />
            </Card>
            <Card title="Latest comments on event changes">
              <CommentList
                items={d.eventChanges.comments.map((c) => ({
                  key: c.id,
                  heading: `${reasonLabel(EVENT_CHANGE_ACTION_LABELS, c.action)} ${c.eventTitle ?? 'an event'}${c.organizationName ? ` (${c.organizationName})` : ''}, ${reasonLabel(EVENT_CHANGE_REASON_LABELS, c.reason)}`,
                  when: c.createdAt,
                  text: c.comment,
                }))}
              />
            </Card>
          </div>

          <Card title="Support by kind">
            {d.support.byKind.length === 0 ? (
              <EmptyState title="No support messages in this period" />
            ) : (
              <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {d.support.byKind.map((k) => (
                  <li
                    key={k.kind}
                    className="flex items-baseline justify-between rounded-md border border-border px-3 py-2 text-brand-ui"
                  >
                    <span className="text-text-primary">{words(k.kind)}</span>
                    <span className="tabular-nums text-text-secondary">
                      <span className="font-semibold text-text-primary">{k.total}</span>
                      {` (${k.open} open)`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="Week by week">
            <DataTable columns={TREND_COLUMNS} rows={d.trend} rowKey={(r) => r.week} />
          </Card>
        </>
      )}
    </div>
  );
}
