'use client';

import { useQuery } from '@tanstack/react-query';
import { api, Card, Skeleton, recordedAt } from '@eticketsgo/web-kit';
import { historyLines, type HistoryEntry, type HistoryLine } from '../lib/history';
import { useHolds } from '../lib/capabilities';

/** Rows per request: the most the audit endpoint returns at once. */
const HISTORY_PAGE = 100;
/** Pages read at most. A record with more history than this says so rather than hiding it. */
const HISTORY_MAX_PAGES = 5;

/** The audit entries for these records, as `Type:id` pairs. See `lib/history.ts`. */
export function useRecordHistory(subjects: string[]) {
  const key = subjects.filter(Boolean).slice(0, 20).join(',');
  // The log needs AUDIT_READ. Not asked for without it, so the network shows no refusal and
  // the record's own page works exactly as before, minus its history card.
  const mayRead = useHolds('AUDIT_READ');
  return useQuery({
    queryKey: ['admin', 'audit', 'subjects', key],
    queryFn: async () => {
      /*
        The whole history, not its newest 50 rows. A busy event (images, focus point moves,
        reviews) passed 50 and the page silently dropped its oldest entries - its creation
        and first submission - while still reading "oldest first".
      */
      const first = await api.admin.audit({ subjects: key, page: 1, pageSize: HISTORY_PAGE });
      const pages = Math.min(first.meta?.totalPages ?? 1, HISTORY_MAX_PAGES);
      const rest = await Promise.all(
        Array.from({ length: Math.max(0, pages - 1) }, (_, i) =>
          api.admin.audit({ subjects: key, page: i + 2, pageSize: HISTORY_PAGE }),
        ),
      );
      return {
        data: [...first.data, ...rest.flatMap((p) => p.data)],
        truncated: (first.meta?.totalPages ?? 1) > HISTORY_MAX_PAGES,
      };
    },
    enabled: mayRead && key.length > 0,
    retry: false,
  });
}

/**
 * "What happened", oldest first, from the audit log.
 *
 * Read-only and never the only place a fact appears: the record's own fields above it stay the
 * source of truth, and this explains how it got there.
 */
export function RecordHistory({
  subjects,
  title = 'What happened',
}: {
  subjects: string[];
  title?: string;
}) {
  const q = useRecordHistory(subjects);
  const mayRead = useHolds('AUDIT_READ');
  if (!mayRead || q.isError) return null;
  const lines = historyLines((q.data?.data ?? []) as HistoryEntry[]);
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
              Showing the newest {HISTORY_PAGE * HISTORY_MAX_PAGES} entries. Older ones are in the
              audit log.
            </p>
          )}
          <HistoryList lines={lines} />
        </>
      )}
    </Card>
  );
}

/** The timeline itself: one line per entry, oldest first, a problem in the error colour. */
export function HistoryList({ lines }: { lines: HistoryLine[] }) {
  return (
    <ol className="space-y-3">
      {lines.map((line, i) => (
        <li key={i} className="flex gap-3 text-brand-ui">
          <span
            aria-hidden
            className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${
              line.problem ? 'bg-status-error' : 'bg-action-primary'
            }`}
          />
          <div className="min-w-0">
            <p className={line.problem ? 'text-status-error' : 'text-text-primary'}>{line.text}</p>
            {line.detail && (
              <p className="break-words text-brand-meta text-text-secondary [overflow-wrap:anywhere]">
                {line.detail}
              </p>
            )}
            <p className="text-brand-meta text-text-muted">
              {recordedAt(line.when)} - {line.who}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}
