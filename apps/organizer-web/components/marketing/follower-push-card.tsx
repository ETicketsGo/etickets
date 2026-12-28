'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  Dialog,
  ErrorState,
  Skeleton,
  api,
  errorMessage,
  useToast,
  type FollowerPushSummary,
} from '@eticketsgo/web-kit';
import { followerPushStatusWords, sendTimeWords } from '@/lib/follower-push';

/**
 * "Tell your followers": one push about this event to followers who turned on app notifications
 * for this organizer in the app (their own switch, off by default; email consent does not count).
 *
 * The organizer sees how many people it would reach - a number, never a name - and the exact
 * words, which are fixed: "New from {organizer}" and "{event}, {date}". There is nothing to
 * type. The server decides everything again on confirm (limits, quiet hours, who qualifies).
 * Hidden entirely while the feature switch is off.
 */
export function FollowerPushCard({ orgId, eventId }: { orgId: string; eventId: string }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const key = ['follower-push', orgId, eventId];
  const q = useQuery({ queryKey: key, queryFn: () => api.marketing.followerPush(orgId, eventId) });
  const send = useMutation({
    mutationFn: () => api.marketing.confirmFollowerPush(orgId, eventId),
    onSuccess: (a) => {
      setConfirming(false);
      toast.push(
        a.status === 'SCHEDULED' && new Date(a.sendAt).getTime() > Date.now() + 60_000
          ? 'Scheduled. It goes out at 09:00 venue time.'
          : 'Sent to the queue. Your followers will get it shortly.',
        'success',
      );
      void qc.invalidateQueries({ queryKey: key });
      void qc.invalidateQueries({ queryKey: ['follower-pushes', orgId] });
    },
    onError: (e) => {
      setConfirming(false);
      toast.push(errorMessage(e), 'error');
      void qc.invalidateQueries({ queryKey: key });
    },
  });

  if (q.isLoading) return <Skeleton className="h-32 w-full" />;
  if (q.isError || !q.data) {
    return <ErrorState message="We could not load follower pushes." onRetry={() => q.refetch()} />;
  }
  const d = q.data;
  if (!d.enabled) return null;

  const people = d.recipients === 1 ? '1 follower' : `${d.recipients} followers`;
  const when = d.sendAt && d.timeZone ? sendTimeWords(d.sendAt, d.timeZone) : null;
  const body = [
    d.preview.eventTitle,
    d.preview.startsAt && d.timeZone
      ? new Date(d.preview.startsAt).toLocaleDateString('en-GB', {
          weekday: 'short',
          day: 'numeric',
          month: 'short',
          timeZone: d.timeZone,
        })
      : null,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <Card title="Tell your followers">
      <div className="space-y-4">
        <p className="text-brand-meta text-text-secondary">
          Send one push to followers who turned on app notifications for you. The words are fixed,
          so there is nothing to write.
        </p>
        <div className="rounded-lg border border-border bg-background-subtle p-3">
          <p className="text-brand-ui font-semibold text-text-primary">{d.preview.title}</p>
          <p className="text-brand-meta text-text-secondary">{body}</p>
        </div>

        {d.announcement ? (
          <AnnouncementStatus a={d.announcement} timeZone={d.timeZone} />
        ) : (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-brand-ui text-text-primary">
                <span className="font-semibold tabular-nums">{people}</span> turned on app
                notifications for you
              </p>
              <p className="text-brand-meta text-text-muted">
                {d.usedInWindow} of {d.limit} used in the last {d.windowDays} days. One per event.
              </p>
            </div>
            <Button
              variant="primary"
              size="sm"
              disabled={!d.canSend}
              onClick={() => setConfirming(true)}
            >
              <BellRing className="h-4 w-4" />
              Tell your followers
            </Button>
          </div>
        )}
        {!d.announcement && d.blockText && (
          <p className="text-brand-meta text-status-warning">{d.blockText}</p>
        )}
      </div>

      <Dialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title="Send this push?"
        description={`It goes to ${people} who turned on app notifications for you, and cannot be sent again for this event.`}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button variant="primary" loading={send.isPending} onClick={() => send.mutate()}>
              Send to {people}
            </Button>
          </div>
        }
      >
        <div className="space-y-3 text-brand-meta text-text-secondary">
          <div className="rounded-lg border border-border bg-background-subtle p-3">
            <p className="text-brand-ui font-semibold text-text-primary">{d.preview.title}</p>
            <p>{body}</p>
          </div>
          <ul className="list-disc space-y-1 pl-5">
            <li>
              Only followers who turned on app notifications for you get it. Email subscribers do
              not, unless they also turned it on in the app.
            </li>
            <li>{when ?? 'It goes out now.'}</li>
            <li>
              You can send {d.limit} of these in any {d.windowDays} days. This one uses 1.
            </li>
          </ul>
        </div>
      </Dialog>
    </Card>
  );
}

function AnnouncementStatus({ a, timeZone }: { a: FollowerPushSummary; timeZone: string | null }) {
  const s = followerPushStatusWords(a, timeZone);
  return (
    <div className="space-y-1">
      <Badge tone={s.tone}>{s.label}</Badge>
      <p className="text-brand-meta text-text-secondary">{s.detail}</p>
    </div>
  );
}
