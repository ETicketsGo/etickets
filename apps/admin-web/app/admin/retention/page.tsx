'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MailCheck, MessageSquareHeart, Repeat, Star, Users } from 'lucide-react';
import {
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
  type Column,
  type PlatformFeedbackList,
} from '@eticketsgo/web-kit';

/**
 * Retention: do customers and organizers come back, and what do they say.
 *
 * Read only and aggregates only. Test events are left out of every figure. The organizer
 * answers below are what organizers chose to tell ETicketsGo in their console; nothing here
 * names a customer.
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

function percent(rate: number | null): string {
  return rate === null ? '-' : `${Math.round(rate * 100)}%`;
}

type FeedbackRow = PlatformFeedbackList['items'][number];

const FEEDBACK_COLUMNS: Column<FeedbackRow>[] = [
  { key: 'date', header: 'Date', render: (r) => dateOnly(r.createdAt) },
  { key: 'organizer', header: 'Organizer', render: (r) => r.organization.name },
  {
    key: 'score',
    header: 'Score',
    render: (r) => <span className="tabular-nums font-semibold">{r.score} / 10</span>,
  },
  {
    key: 'comment',
    header: 'Comment',
    render: (r) =>
      r.comment ? (
        <span className="whitespace-pre-line break-words">{r.comment}</span>
      ) : (
        <span className="text-text-muted">No comment</span>
      ),
  },
];

export default function RetentionPage() {
  const [preset, setPreset] = useState<Preset>('90');
  const range = { from: isoDaysAgo(Number(preset)) };

  const report = useQuery({
    queryKey: ['admin-retention', preset],
    queryFn: () => api.retention.adminReport(range),
  });
  const platform = useQuery({
    queryKey: ['admin-platform-feedback', preset],
    queryFn: () => api.retention.adminPlatformFeedback(range),
  });

  const r = report.data;
  const p = platform.data;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Retention"
        description="Whether customers and organizers come back, and how they rate their experience. Test events are left out."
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

      {report.isError ? (
        <ErrorState message="We could not load the report." onRetry={() => report.refetch()} />
      ) : !r ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        <div
          className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
          data-testid="retention-figures"
        >
          <StatCard
            label="Repeat buyers"
            value={percent(r.customers.repeatRate)}
            icon={Repeat}
            hint={`${r.customers.repeatBuyers} of ${r.customers.buyers} customers who booked in this period have booked 2 or more different events`}
          />
          <StatCard
            label="Returning organizers"
            value={percent(r.organizers.returningRate)}
            icon={Users}
            hint={`${r.organizers.returning} of ${r.organizers.active} organizers with a show in this period have run 2 or more events`}
          />
          <StatCard
            label="Feedback emails answered"
            value={percent(r.feedbackRequests.answerRate)}
            icon={MailCheck}
            hint={`${r.feedbackRequests.answered} of ${r.feedbackRequests.sent} How was it? emails sent in this period`}
          />
          <StatCard
            label="Average event rating"
            value={r.ratings.average === null ? '-' : `${r.ratings.average.toFixed(1)} / 5`}
            icon={Star}
            hint={`${r.ratings.count} ratings written in this period`}
          />
        </div>
      )}

      <Card title="What organizers tell us about ETicketsGo">
        {platform.isError ? (
          <ErrorState
            message="We could not load organizer feedback."
            onRetry={() => platform.refetch()}
          />
        ) : !p ? (
          <Skeleton className="h-32 w-full" />
        ) : (
          <div className="space-y-4">
            <div
              className="grid grid-cols-1 gap-4 sm:grid-cols-3"
              data-testid="platform-feedback-figures"
            >
              <StatCard
                label="Net Promoter Score"
                value={p.nps === null ? '-' : p.nps}
                icon={MessageSquareHeart}
                hint="Share scoring 9-10 minus share scoring 0-6"
              />
              <StatCard
                label="Average score"
                value={p.average === null ? '-' : `${p.average.toFixed(1)} / 10`}
              />
              <StatCard
                label="Answers"
                value={p.answered}
                hint={`${p.dismissed} closed the question without answering. Each organizer is asked at most once every ${p.intervalDays} days.`}
              />
            </div>
            {p.items.length === 0 ? (
              <EmptyState
                title="No answers in this period"
                hint="Organizers are asked after one of their events has finished."
              />
            ) : (
              <DataTable columns={FEEDBACK_COLUMNS} rows={p.items} rowKey={(row) => row.id} />
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
