'use client';

import { useQuery } from '@tanstack/react-query';
import { api, Card } from '@eticketsgo/web-kit';
import { reviewStatusView, type ReviewStatusView } from './review-status-model';

/**
 * Where the event stands with review, in the organizer's portal: in review and what is being
 * reviewed; paused with changes that will need review; or the last decision with the note.
 *
 * Every marker says its meaning in words (Added / Removed / Changed). Text the organizer wrote
 * is rendered as text.
 */
const TONE: Record<ReviewStatusView['tone'], string> = {
  info: 'border-status-info/40 bg-tint-info',
  warning: 'border-status-warning/40 bg-tint-warning',
  success: 'border-status-success/40 bg-tint-success',
  danger: 'border-status-error/40 bg-tint-error',
};
const KIND_WORDS = { added: 'Added', removed: 'Removed', modified: 'Changed' } as const;

export function ReviewStatusCard({
  eventId,
  status,
  when,
}: {
  eventId: string;
  /** Refetches when the status changes, so a decision shows without a reload. */
  status: string;
  when: (iso: string) => string;
}) {
  const q = useQuery({
    queryKey: ['event-review-status', eventId, status],
    queryFn: () => api.events.reviewStatus(eventId, 'en'),
    retry: false,
  });
  const view = reviewStatusView(q.data, when);
  if (!view) return null;

  return (
    <section aria-label="Review" id="review">
      <Card title={view.heading} className={`border ${TONE[view.tone]}`}>
        <div className="space-y-3 text-brand-control text-text-primary">
          {view.lines.map((l) => (
            <p key={l}>{l}</p>
          ))}

          {view.changesHeading && (
            <div>
              <h3 className="mb-2 font-semibold">{view.changesHeading}</h3>
              <ul className="space-y-2">
                {view.changes.map((c, i) => (
                  <li
                    key={`${c.label}-${i}`}
                    className="rounded-md border border-border bg-background-surface p-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded border border-border px-1.5 py-0.5 text-brand-label font-semibold">
                        {KIND_WORDS[c.kind]}
                      </span>
                      <span className="font-medium">{c.label}</span>
                      {!c.reviewed && (
                        <span className="text-brand-meta text-text-muted">(no review needed)</span>
                      )}
                    </div>
                    <dl className="mt-1.5 grid gap-1 text-brand-ui grid-cols-1 sm:grid-cols-2">
                      <div className="min-w-0">
                        <dt className="text-brand-meta text-text-muted">Approved</dt>
                        <dd className="line-clamp-4 break-words [overflow-wrap:anywhere]">
                          {c.before}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-brand-meta text-text-muted">Now</dt>
                        <dd className="line-clamp-4 break-words [overflow-wrap:anywhere]">
                          {c.after}
                        </dd>
                      </div>
                    </dl>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {view.namedOnly.length > 0 && (
            <p className="text-brand-ui">
              Changed: {view.namedOnly.join(', ')}. The earlier approved version of this event was
              not kept, so only what changed is shown.
            </p>
          )}

          {view.decision && (
            <div className="border-t border-border pt-3 text-brand-ui">
              <p>
                <span className="font-semibold">{view.decision.outcome}</span> on{' '}
                {when(view.decision.at)}.
              </p>
              {view.decision.note && (
                <p className="mt-1 break-words [overflow-wrap:anywhere]">
                  Note from the platform team: {view.decision.note}
                </p>
              )}
            </div>
          )}
        </div>
      </Card>
    </section>
  );
}
