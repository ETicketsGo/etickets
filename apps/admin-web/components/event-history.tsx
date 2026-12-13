'use client';

import { useQuery } from '@tanstack/react-query';
import { api, Card, Skeleton } from '@eticketsgo/web-kit';
import { historyLines, type HistoryEntry } from '../lib/history';
import { useHolds } from '../lib/capabilities';
import { HistoryList } from './record-history';

/** An event's whole life from the API: its own audit rows and its dates', oldest first. */
export function useEventHistory(eventId: string) {
  // The history needs AUDIT_READ (and EVENT_REVIEW, which this page already needs).
  const mayRead = useHolds('AUDIT_READ');
  return useQuery({
    queryKey: ['admin', 'event-history', eventId],
    queryFn: () => api.admin.eventHistory(eventId),
    enabled: mayRead && !!eventId,
    retry: false,
  });
}

/**
 * "What happened to this event": created, sent for review, approved or turned down, changed,
 * paused and resumed, dates moved or cancelled, cancelled, archived or deleted, over. Each line
 * says who did it and in what role, why when they said, and when.
 *
 * It reads the event's dates too, which the generic record history could not: a show cancelled
 * or moved is written against the date, not the event. Times of moved dates are at the venue.
 *
 * Hidden without AUDIT_READ, like every history card.
 */
export function EventHistory({
  eventId,
  title = 'What happened to this event',
}: {
  eventId: string;
  title?: string;
}) {
  const q = useEventHistory(eventId);
  const mayRead = useHolds('AUDIT_READ');
  if (!mayRead || q.isError) return null;
  const lines = historyLines((q.data?.entries ?? []) as HistoryEntry[], {
    timeZone: q.data?.timeZone,
  });
  return (
    <Card title={title}>
      {q.isLoading ? (
        <Skeleton className="h-20 w-full" />
      ) : lines.length === 0 ? (
        <p className="text-brand-ui text-text-muted">Nothing has been recorded about this yet.</p>
      ) : (
        <>
          {q.data?.truncated && (
            <p className="mb-3 text-brand-meta text-text-muted">
              Showing the first {lines.length} entries. Later ones are in the audit log.
            </p>
          )}
          <HistoryList lines={lines} />
        </>
      )}
    </Card>
  );
}
