'use client';

import { Fragment } from 'react';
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
  const salesOf = (a: (typeof rows)[number]) =>
    a.sales.length ? a.sales : [{ currency: '', bookings: 0, tickets: 0, ticketRevenueMinor: 0 }];
  const revenue = (x: { currency: string; ticketRevenueMinor: number }) =>
    x.currency ? (
      <>
        {money(x.ticketRevenueMinor, x.currency)}{' '}
        <span className="text-text-muted">{x.currency}</span>
      </>
    ) : (
      '-'
    );
  return (
    <Card title="Follower pushes">
      {rows.length === 0 ? (
        <p className="text-brand-meta text-text-secondary">
          No follower pushes yet. Use Tell your followers on an event&rsquo;s promote page.
        </p>
      ) : (
        <div className="space-y-3">
          {/* Phones: one block per push. */}
          <ul className="space-y-3 sm:hidden">
            {rows.map((a) => {
              const s = followerPushStatusWords(a, null);
              return (
                <li key={a.id} className="rounded-lg border border-border p-3">
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-brand-ui font-semibold text-text-primary">{a.eventTitle}</p>
                    <Badge tone={s.tone}>{s.label}</Badge>
                  </div>
                  <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-brand-meta">
                    <dt className="text-text-muted">Could get it</dt>
                    <dd className="text-right tabular-nums">{a.eligible}</dd>
                    <dt className="text-text-muted">Delivered</dt>
                    <dd className="text-right tabular-nums">
                      {a.status === 'QUEUED' ? a.sent : '-'}
                    </dd>
                    {salesOf(a).map((x) => (
                      <Fragment key={x.currency || 'none'}>
                        <dt className="text-text-muted">Confirmed bookings</dt>
                        <dd className="text-right tabular-nums">{x.bookings}</dd>
                        <dt className="text-text-muted">Tickets</dt>
                        <dd className="text-right tabular-nums">{x.tickets}</dd>
                        <dt className="text-text-muted">Ticket revenue</dt>
                        <dd className="text-right tabular-nums">{revenue(x)}</dd>
                      </Fragment>
                    ))}
                  </dl>
                </li>
              );
            })}
          </ul>
          {/* Wider screens: a table, like the email results above. */}
          <div className="hidden overflow-x-auto sm:block">
            <table className="w-full text-left text-brand-meta">
              <thead className="text-text-muted">
                <tr>
                  <th className="py-2 pr-3 font-medium">Event</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 text-right font-medium">Could get it</th>
                  <th className="px-3 py-2 text-right font-medium">Delivered</th>
                  <th className="px-3 py-2 text-right font-medium">Confirmed bookings</th>
                  <th className="px-3 py-2 text-right font-medium">Tickets</th>
                  <th className="py-2 pl-3 text-right font-medium">
                    Ticket revenue (before refunds)
                  </th>
                </tr>
              </thead>
              <tbody className="text-text-secondary">
                {rows.map((a) => {
                  const s = followerPushStatusWords(a, null);
                  return salesOf(a).map((x, i) => (
                    <tr key={`${a.id}-${x.currency}`} className="border-t border-border">
                      <td className="py-2 pr-3 text-text-primary">{i === 0 ? a.eventTitle : ''}</td>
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
                      <td className="py-2 pl-3 text-right tabular-nums">{revenue(x)}</td>
                    </tr>
                  ));
                })}
              </tbody>
            </table>
          </div>
          <p className="text-brand-meta text-text-muted">
            A booking counts when the buyer tapped the push and booked that event in the same visit.
            Confirmed bookings only; ticket revenue is before fees, tax and refunds. Opens are not
            counted.
          </p>
        </div>
      )}
    </Card>
  );
}
