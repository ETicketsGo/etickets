'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ErrorState,
  Input,
  Skeleton,
  Textarea,
  api,
  dateOnly,
  errorMessage,
  useToast,
  type FeaturedRequestRow,
} from '@eticketsgo/web-kit';
import { featuredLiveWindow, featuredStatusWords, preferredDateIso } from '@/lib/marketing';

const tone = (s: FeaturedRequestRow['status'], ended?: string | null) =>
  ended
    ? 'neutral'
    : s === 'APPROVED'
      ? 'success'
      : s === 'PENDING'
        ? 'info'
        : s === 'REJECTED'
          ? 'error'
          : 'neutral';

/**
 * Ask for a featured spot on the storefront home. Free. One open request per event; it can be
 * withdrawn while waiting. A Super Admin approves with dates or says why not, and that reason is
 * shown here. The event is only shown while it is published and still selling.
 */
export function FeaturedRequestCard({
  orgId,
  eventId,
  published,
}: {
  orgId: string;
  eventId: string;
  published: boolean;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [from, setFrom] = useState('');
  const [until, setUntil] = useState('');
  const [note, setNote] = useState('');
  const key = ['featured', orgId, eventId];
  const q = useQuery({ queryKey: key, queryFn: () => api.marketing.featured(orgId, eventId) });
  const send = useMutation({
    mutationFn: () =>
      api.marketing.requestFeatured(orgId, eventId, {
        preferredFrom: preferredDateIso(from, 'start'),
        preferredUntil: preferredDateIso(until, 'end'),
        note: note.trim() || null,
      }),
    onSuccess: () => {
      toast.push('Request sent. We will review it.', 'success');
      setNote('');
      void qc.invalidateQueries({ queryKey: key });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });
  const withdraw = useMutation({
    mutationFn: (id: string) => api.marketing.withdrawFeatured(orgId, eventId, id),
    onSuccess: () => {
      toast.push('Request withdrawn.', 'success');
      void qc.invalidateQueries({ queryKey: key });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  if (q.isLoading) return <Skeleton className="h-40 w-full" />;
  if (q.isError || !q.data) {
    return (
      <ErrorState message="We could not load featured requests." onRetry={() => q.refetch()} />
    );
  }
  if (q.data.isFilm) {
    return (
      <div id="featured">
        <Card title="Featured spot on the home page">
          <p className="text-brand-meta text-text-secondary">
            Films cannot be featured on the home page. Films are listed on the Movies pages.
          </p>
        </Card>
      </div>
    );
  }
  const open = q.data.requests.find((r) => r.status === 'PENDING');
  const last = q.data.requests[0];
  const live = featuredLiveWindow(q.data);

  return (
    <div id="featured">
      <Card title="Featured spot on the home page">
        <div className="space-y-4">
          <p className="text-brand-meta text-text-secondary">
            Ask to have this event shown in the Featured row on the ETicketsGo home page. It is
            free, and we decide each request. A featured event is labelled Featured, and is shown
            only while it is published and still on sale.
          </p>

          {live && (
            <p className="text-brand-meta text-text-primary">
              <Badge tone="success">Featured</Badge> {dateOnly(live.featuredFrom!)} to{' '}
              {dateOnly(live.featuredUntil!)}
            </p>
          )}

          {last &&
            last.status !== 'PENDING' &&
            last.status !== 'WITHDRAWN' &&
            !(live && last.status === 'APPROVED') && (
              <div className="rounded-lg border border-border bg-background-subtle p-3 text-brand-meta">
                <Badge tone={tone(last.status, last.endedAt)}>{featuredStatusWords(last)}</Badge>
                {last.status === 'APPROVED' &&
                  !last.endedAt &&
                  last.approvedFrom &&
                  last.approvedUntil && (
                    <span className="ml-2 text-text-secondary">
                      {dateOnly(last.approvedFrom)} to {dateOnly(last.approvedUntil)}
                    </span>
                  )}
                {last.endedAt && (
                  <p className="mt-2 text-text-secondary">
                    This spot was ended early on {dateOnly(last.endedAt)}.
                  </p>
                )}
                {last.decisionReason && (
                  <p className="mt-2 text-text-secondary">
                    {last.status === 'REJECTED' ? 'Reason' : 'Note'}: {last.decisionReason}
                  </p>
                )}
              </div>
            )}

          {open ? (
            <div className="space-y-3">
              <p className="text-brand-meta text-text-primary">
                <Badge tone="info">{featuredStatusWords(open)}</Badge>{' '}
                <span className="text-text-secondary">
                  Sent {dateOnly(open.createdAt)}
                  {open.preferredFrom && open.preferredUntil
                    ? `, preferred ${dateOnly(open.preferredFrom, undefined, 'UTC')} to ${dateOnly(open.preferredUntil, undefined, 'UTC')}`
                    : ''}
                </span>
              </p>
              <Button
                variant="outline"
                size="sm"
                loading={withdraw.isPending}
                onClick={() => withdraw.mutate(open.id)}
              >
                Withdraw request
              </Button>
            </div>
          ) : !published ? (
            <p className="text-brand-meta text-status-warning">
              Publish this event first. Only published events can be featured.
            </p>
          ) : (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                send.mutate();
              }}
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Input
                  label="Preferred start (optional)"
                  type="date"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                />
                <Input
                  label="Preferred end (optional)"
                  type="date"
                  value={until}
                  onChange={(e) => setUntil(e.target.value)}
                />
              </div>
              <Textarea
                label="Note for the team (optional)"
                rows={3}
                maxLength={500}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                hint="Why now? A launch, a sale window, a special guest."
              />
              <Button type="submit" icon={Sparkles} loading={send.isPending}>
                Request a featured spot
              </Button>
            </form>
          )}
        </div>
      </Card>
    </div>
  );
}
