'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Badge,
  Button,
  Card,
  Dialog,
  EmptyState,
  ErrorState,
  Input,
  PageHeader,
  Select,
  Skeleton,
  Textarea,
  api,
  dateOnly,
  errorMessage,
  useToast,
  type BadgeTone,
  type FeaturedAdminRow,
  type FeaturedRequestStatusValue,
} from '@eticketsgo/web-kit';
import { Sparkles } from 'lucide-react';
import { calendarDate, canEndNow, decisionNoteLabel } from '@/lib/featured';

const TONE: Record<FeaturedRequestStatusValue, BadgeTone> = {
  PENDING: 'warning',
  APPROVED: 'success',
  REJECTED: 'error',
  WITHDRAWN: 'neutral',
};

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (n: number) => new Date(Date.now() + n * 86_400_000);

/**
 * Featured requests: organizers ask for a spot in the home page's Featured row. A Super Admin
 * approves with a date range (at most 90 days) or says why not; the organizer sees the reason.
 * No payment: pricing for featuring is an owner decision.
 */
export default function FeaturedRequestsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const [status, setStatus] = useState<FeaturedRequestStatusValue | 'ALL'>('PENDING');
  const [deciding, setDeciding] = useState<{
    row: FeaturedAdminRow;
    mode: 'approve' | 'reject';
  } | null>(null);
  const [ending, setEnding] = useState<FeaturedAdminRow | null>(null);
  const [from, setFrom] = useState(ymd(new Date()));
  const [until, setUntil] = useState(ymd(addDays(14)));
  const [text, setText] = useState('');

  const list = useQuery({
    queryKey: ['admin', 'featured', status],
    queryFn: () => api.admin.featured.list(status),
  });
  const done = () => {
    setDeciding(null);
    setText('');
    void qc.invalidateQueries({ queryKey: ['admin', 'featured'] });
  };
  const approve = useMutation({
    mutationFn: (id: string) =>
      api.admin.featured.approve(id, {
        from: new Date(`${from}T00:00:00`).toISOString(),
        until: new Date(`${until}T23:59:59`).toISOString(),
        note: text.trim() || null,
      }),
    onSuccess: () => {
      toast.push('Approved. The event is featured for those dates.', 'success');
      done();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });
  const reject = useMutation({
    mutationFn: (id: string) => api.admin.featured.reject(id, text),
    onSuccess: () => {
      toast.push('Rejected. The organizer can see the reason.', 'success');
      done();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const end = useMutation({
    mutationFn: (id: string) => api.admin.featured.end(id),
    onSuccess: () => {
      toast.push('Ended. The event is no longer in the Featured row.', 'success');
      setEnding(null);
      void qc.invalidateQueries({ queryKey: ['admin', 'featured'] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Featured requests"
        description="Organizers ask to be shown in the Featured row on the home page. Super Admin decides."
        action={
          <Select
            label="Show"
            value={status}
            onChange={(e) => setStatus(e.target.value as FeaturedRequestStatusValue | 'ALL')}
          >
            <option value="PENDING">Waiting for review</option>
            <option value="APPROVED">Approved</option>
            <option value="REJECTED">Rejected</option>
            <option value="WITHDRAWN">Withdrawn</option>
            <option value="ALL">All</option>
          </Select>
        }
      />

      {list.isLoading ? (
        <Skeleton className="h-40 w-full" />
      ) : list.isError ? (
        <ErrorState message={errorMessage(list.error)} onRetry={() => list.refetch()} />
      ) : !list.data || list.data.length === 0 ? (
        <EmptyState
          icon={Sparkles}
          title="Nothing here"
          hint="Requests from organizers appear in this list."
        />
      ) : (
        <ul className="space-y-3">
          {list.data.map((r) => (
            <li key={r.id}>
              <Card>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <p className="text-brand-ui font-semibold text-text-primary">{r.eventTitle}</p>
                    <p className="text-brand-meta text-text-secondary">
                      {r.organizerName} - {r.city}, {r.country}
                    </p>
                    <p className="text-brand-meta text-text-secondary">
                      <Badge tone={TONE[r.status]}>{r.status.toLowerCase()}</Badge> Asked{' '}
                      {dateOnly(r.createdAt)}
                      {r.preferredFrom && r.preferredUntil
                        ? `, would like ${calendarDate(r.preferredFrom)} to ${calendarDate(r.preferredUntil)}`
                        : ''}
                    </p>
                    {r.note && (
                      <p className="text-brand-meta text-text-primary">&quot;{r.note}&quot;</p>
                    )}
                    {r.status === 'APPROVED' && r.approvedFrom && r.approvedUntil && (
                      <p className="text-brand-meta text-text-secondary">
                        Featured {dateOnly(r.approvedFrom)} to {dateOnly(r.approvedUntil)}
                      </p>
                    )}
                    {r.endedAt && (
                      <p className="text-brand-meta text-text-secondary">
                        Ended early {dateOnly(r.endedAt)}
                      </p>
                    )}
                    {r.decisionReason && (
                      <p className="text-brand-meta text-text-secondary">
                        {decisionNoteLabel(r.status)}: {r.decisionReason}
                      </p>
                    )}
                    {r.eventStatus !== 'PUBLISHED' && (
                      <p className="text-brand-meta text-status-warning">
                        The event is {r.eventStatus.toLowerCase().replace('_', ' ')}, so it cannot
                        be featured.
                      </p>
                    )}
                  </div>
                  {canEndNow(r) && (
                    <div className="flex shrink-0 gap-2">
                      <Button size="sm" variant="outline" onClick={() => setEnding(r)}>
                        End now
                      </Button>
                    </div>
                  )}
                  {r.status === 'PENDING' && (
                    <div className="flex shrink-0 gap-2">
                      <Button
                        size="sm"
                        disabled={r.eventStatus !== 'PUBLISHED'}
                        onClick={() => {
                          setText('');
                          setDeciding({ row: r, mode: 'approve' });
                        }}
                      >
                        Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setText('');
                          setDeciding({ row: r, mode: 'reject' });
                        }}
                      >
                        Reject
                      </Button>
                    </div>
                  )}
                </div>
              </Card>
            </li>
          ))}
        </ul>
      )}

      {ending && (
        <Dialog
          open
          onClose={() => setEnding(null)}
          title="End featured spot now"
          description={ending.eventTitle}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setEnding(null)}>
                Cancel
              </Button>
              <Button loading={end.isPending} onClick={() => end.mutate(ending.id)}>
                End now
              </Button>
            </div>
          }
        >
          <p className="text-brand-meta text-text-secondary">
            The event leaves the Featured row on the home page straight away. This cannot be undone;
            to feature it again the organizer has to ask again.
          </p>
        </Dialog>
      )}

      {deciding && (
        <Dialog
          open
          onClose={() => setDeciding(null)}
          title={deciding.mode === 'approve' ? 'Approve featured spot' : 'Reject request'}
          description={deciding.row.eventTitle}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setDeciding(null)}>
                Cancel
              </Button>
              {deciding.mode === 'approve' ? (
                <Button loading={approve.isPending} onClick={() => approve.mutate(deciding.row.id)}>
                  Approve
                </Button>
              ) : (
                <Button
                  loading={reject.isPending}
                  disabled={text.trim().length < 10}
                  onClick={() => reject.mutate(deciding.row.id)}
                >
                  Reject
                </Button>
              )}
            </div>
          }
        >
          {deciding.mode === 'approve' ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Input
                  label="Featured from"
                  type="date"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                />
                <Input
                  label="Featured until"
                  type="date"
                  value={until}
                  onChange={(e) => setUntil(e.target.value)}
                />
              </div>
              <p className="text-brand-meta text-text-muted">
                At most 90 days. The event shows in the Featured row only while it is published and
                still on sale.
              </p>
              <Textarea
                label="Note for the organizer (optional)"
                rows={2}
                maxLength={500}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </div>
          ) : (
            <Textarea
              label="Reason (the organizer will see this)"
              rows={3}
              maxLength={500}
              value={text}
              onChange={(e) => setText(e.target.value)}
              hint="At least 10 characters."
            />
          )}
        </Dialog>
      )}
    </div>
  );
}
