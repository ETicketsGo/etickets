'use client';

import { useQuery } from '@tanstack/react-query';
import { BarChart3 } from 'lucide-react';
import { api, Card, EmptyState, ErrorState, Skeleton, money } from '@eticketsgo/web-kit';
import { channelLabel, groupShareRows } from '@/lib/marketing';

/**
 * Confirmed sales by the share link the buyer came from. Aggregates only: no buyer, no booking.
 * Ticket revenue is subtotal less discount, per currency (never added across currencies), the
 * same definition the email-campaign results use; fees and tax are not in it.
 */
export function ShareResultsCard({ orgId, eventId }: { orgId: string; eventId?: string }) {
  const q = useQuery({
    queryKey: ['share-results', orgId, eventId ?? 'all'],
    queryFn: () => api.marketing.shareResults(orgId, eventId),
  });
  return (
    <Card title="Results from your share links">
      {q.isLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : q.isError ? (
        <ErrorState
          message="We could not load these results. Please try again."
          onRetry={() => q.refetch()}
        />
      ) : !q.data || q.data.rows.length === 0 ? (
        <EmptyState
          icon={BarChart3}
          title="No confirmed sales yet"
          hint="Share the links above. Sales that come from them show up here, by channel."
        />
      ) : (
        <div className="space-y-5">
          {groupShareRows(q.data.rows).map((g) => (
            <div key={g.eventId}>
              {!eventId && (
                <h3 className="mb-2 text-brand-ui font-semibold text-text-primary">
                  {g.eventTitle}
                </h3>
              )}
              <div className="overflow-x-auto">
                <table className="w-full text-left text-brand-meta">
                  <thead className="text-text-muted">
                    <tr>
                      <th className="py-1 pr-4 font-medium">Channel</th>
                      <th className="py-1 pr-4 text-right font-medium">Confirmed bookings</th>
                      <th className="py-1 pr-4 text-right font-medium">Tickets</th>
                      <th className="py-1 text-right font-medium">
                        Ticket revenue (before refunds)
                      </th>
                    </tr>
                  </thead>
                  <tbody className="text-text-secondary">
                    {g.rows.map((r) => (
                      <tr key={`${r.source}-${r.currency}`} className="border-t border-border">
                        <td className="py-2 pr-4 text-text-primary">{channelLabel(r.source)}</td>
                        <td className="py-2 pr-4 text-right tabular-nums">{r.bookings}</td>
                        <td className="py-2 pr-4 text-right tabular-nums">{r.tickets}</td>
                        <td className="py-2 text-right tabular-nums">
                          {money(r.ticketRevenueMinor, r.currency)}{' '}
                          <span className="text-text-muted">{r.currency}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
          <p className="text-brand-meta text-text-muted">
            Confirmed bookings only. Ticket revenue is the ticket price after any discount, before
            fees, tax and any refunds (a partly refunded booking counts at its full ticket value). A
            sale counts for the last tracked link the buyer used in that visit.
          </p>
        </div>
      )}
    </Card>
  );
}
