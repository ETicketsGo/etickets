'use client';

import { useQuery } from '@tanstack/react-query';
import { api, Badge, Card, ErrorState, Skeleton, money } from '@eticketsgo/web-kit';
import { followerPushStatusWords } from '@/lib/follower-push';

/**
 * Follower pushes next to email results: per push, who it reached (counts) and the confirmed
 * bookings that came from a tap on it (bookings tagged `push`). Ticket value before refunds,
 * per currency, the same figure as the share-link results. Hidden while the feature is off.
 */
export function FollowerPushResultsCard({ orgId }: { orgId: string }) {
  const q = useQuery({
    queryKey: ['follower-pushes', orgId],
    queryFn: () => api.marketing.followerPushes(orgId),
  });
  if (q.isLoading) return <Skeleton className="h-24 w-full" />;
  if (q.isError || !q.data) {
    return (
      <ErrorState message="We could not load follower push results." onRetry={() => q.refetch()} />
    );
  }
  if (!q.data.enabled) return null;
  const rows = q.data.announcements;
  return (
    <Card title="Follower pushes" padding="none">
      {rows.length === 0 ? (
        <p className="p-5 text-brand-meta text-text-secondary">
          No follower pushes yet. Use Tell your followers on an event&rsquo;s promote page.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-brand-meta">
            <thead className="text-text-muted">
              <tr>
                <th className="px-5 py-2 font-medium">Event</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 text-right font-medium">Could get it</th>
                <th className="px-3 py-2 text-right font-medium">Delivered</th>
                <th className="px-3 py-2 text-right font-medium">Confirmed bookings</th>
                <th className="px-3 py-2 text-right font-medium">Tickets</th>
                <th className="px-5 py-2 text-right font-medium">
                  Ticket revenue (before refunds)
                </th>
              </tr>
            </thead>
            <tbody className="text-text-secondary">
              {rows.map((a) => {
                const s = followerPushStatusWords(a, null);
                const sales = a.sales.length
                  ? a.sales
                  : [{ currency: '', bookings: 0, tickets: 0, ticketRevenueMinor: 0 }];
                return sales.map((x, i) => (
                  <tr key={`${a.id}-${x.currency}`} className="border-t border-border">
                    <td className="px-5 py-2 text-text-primary">{i === 0 ? a.eventTitle : ''}</td>
                    <td className="px-3 py-2">
                      {i === 0 ? <Badge tone={s.tone}>{s.label}</Badge> : null}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {i === 0 ? a.eligible : ''}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {i === 0 ? (a.status === 'QUEUED' ? a.sent : '-') : ''}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{x.bookings}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{x.tickets}</td>
                    <td className="px-5 py-2 text-right tabular-nums">
                      {x.currency ? (
                        <>
                          {money(x.ticketRevenueMinor, x.currency)}{' '}
                          <span className="text-text-muted">{x.currency}</span>
                        </>
                      ) : (
                        '-'
                      )}
                    </td>
                  </tr>
                ));
              })}
            </tbody>
          </table>
          <p className="px-5 py-3 text-brand-meta text-text-muted">
            A booking counts when the buyer tapped the push and booked that event in the same visit.
            Confirmed bookings only. Opens are not counted.
          </p>
        </div>
      )}
    </Card>
  );
}
