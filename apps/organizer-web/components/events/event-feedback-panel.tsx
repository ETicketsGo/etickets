'use client';

import { useQuery } from '@tanstack/react-query';
import { MessageSquareQuote, Star } from 'lucide-react';
import { api, Card, MetricCard, Skeleton, dateOnly } from '@eticketsgo/web-kit';

/**
 * What attendees said about this event: the average, the 1-5 spread, how many rated it, and
 * their comments.
 *
 * No author in the console. The API sends no name, email or id with a comment, and this panel
 * never asks for one. This is not anonymity: the same review is public on the event page under
 * the author's name, and the panel's note says so. The point is narrower: the console is where an organizer could otherwise join a comment to an
 * order and a phone number. Draws nothing while the ratings view is switched off, or for a
 * member the API refuses.
 */
export function EventFeedbackPanel({ eventId }: { eventId: string }) {
  const q = useQuery({
    queryKey: ['event-feedback', eventId],
    queryFn: () => api.retention.eventFeedback(eventId),
    retry: false,
    staleTime: 60_000,
  });

  if (q.isLoading) return <Skeleton className="h-40 w-full" />;
  if (q.isError || !q.data || !q.data.enabled) return null;
  const f = q.data;
  const max = Math.max(1, ...Object.values(f.distribution));

  return (
    <div data-testid="event-feedback-panel">
      <Card title="Attendee ratings">
        {f.count === 0 ? (
          <p className="text-brand-ui text-text-muted">
            No ratings yet. After the event, everyone who booked with an account is asked how it was
            {f.requestsSent > 0 ? ` (${f.requestsSent} asked so far)` : ''}.
          </p>
        ) : (
          <div className="space-y-6">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <MetricCard
                label="Average rating"
                value={`${(f.average ?? 0).toFixed(1)} / 5`}
                icon={Star}
              />
              <MetricCard label="Ratings" value={f.count} />
              <MetricCard
                label="Asked by email"
                value={f.requestsSent}
                hint="People sent a How was it? email"
              />
            </div>

            <div>
              <h3 className="mb-2 text-brand-control font-semibold text-text-primary">
                How people rated it
              </h3>
              <ul className="space-y-1.5" aria-label="Ratings from 5 down to 1">
                {([5, 4, 3, 2, 1] as const).map((n) => {
                  const count = f.distribution[n] ?? 0;
                  return (
                    <li key={n} className="flex items-center gap-3 text-brand-ui">
                      <span className="w-14 shrink-0 tabular-nums text-text-secondary">
                        {n} {n === 1 ? 'star' : 'stars'}
                      </span>
                      <span className="h-2.5 min-w-0 flex-1 overflow-hidden rounded-full bg-background-subtle">
                        <span
                          className="block h-full rounded-full bg-action-primary"
                          style={{ width: `${(count / max) * 100}%` }}
                        />
                      </span>
                      <span className="w-8 shrink-0 text-right tabular-nums text-text-muted">
                        {count}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div>
              <h3 className="mb-1 text-brand-control font-semibold text-text-primary">Comments</h3>
              <p className="mb-3 text-brand-meta text-text-muted">
                Names are not shown here. Reviews with a comment also appear on your public event
                page under the reviewer&apos;s name.
              </p>
              {f.comments.length === 0 ? (
                <p className="text-brand-ui text-text-muted">Nobody has left a comment yet.</p>
              ) : (
                <ul className="space-y-3">
                  {f.comments.map((c, i) => (
                    <li
                      key={`${c.createdAt}-${i}`}
                      className="rounded-lg border border-border bg-background-surface px-4 py-3"
                    >
                      <div className="mb-1 flex items-center gap-2 text-brand-meta text-text-muted">
                        <MessageSquareQuote className="h-3.5 w-3.5" aria-hidden />
                        <span className="tabular-nums">
                          {c.rating} out of 5 - {dateOnly(c.createdAt)}
                        </span>
                      </div>
                      <p className="whitespace-pre-line break-words text-brand-ui text-text-primary">
                        {c.comment}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
