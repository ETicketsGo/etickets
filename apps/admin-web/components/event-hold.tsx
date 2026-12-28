'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
  api,
  Button,
  Card,
  Dialog,
  Input,
  Skeleton,
  Textarea,
  errorMessage,
  recordedAt,
  useToast,
  type EventPayoutHold,
} from '@eticketsgo/web-kit';

/*
  ── THIS EVENT'S HOLDING PERIOD ─────────────────────────────────────────────────────────
  When the event's money may be settled, and why. An admin may give the event its own holding
  period (0-30 days) with a reason; below the platform's it is an early release, which only a
  super admin may make, under a fresh second factor. It changes WHEN the money may be settled -
  never bank verification, event completion, disputes or duplicate protection - and a payout
  holding early-released money is recorded paid only once the provider has settled it.
*/
export function EventHoldCard({
  eventId,
  title = 'Holding period',
  onChanged,
  openRequest = 0,
}: {
  eventId: string;
  title?: string;
  onChanged?: () => void;
  /** Bump to open the change dialog from elsewhere on the page (for "Approve early payout"). */
  openRequest?: number;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState('');
  const [why, setWhy] = useState('');
  const q = useQuery({
    queryKey: ['admin', 'event-hold', eventId],
    queryFn: () => api.admin.eventHold(eventId),
  });
  const save = useMutation({
    mutationFn: () =>
      api.admin.setEventHold(eventId, days.trim() === '' ? null : Number(days), why.trim()),
    onSuccess: (r: EventPayoutHold) => {
      toast.push(
        r.earlyRelease
          ? `Early release recorded: ${r.holdDays} ${r.holdDays === 1 ? 'day' : 'days'} after the show.`
          : 'Holding period saved.',
        'success',
      );
      setOpen(false);
      setWhy('');
      void qc.invalidateQueries({ queryKey: ['admin', 'event-hold', eventId] });
      onChanged?.();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });
  const h = q.data;
  useEffect(() => {
    if (openRequest > 0) {
      setDays('0');
      setOpen(true);
    }
  }, [openRequest]);
  const typed = days.trim() === '' ? null : Number(days);
  const early = h != null && typed != null && typed < h.platformHoldDays;
  const valid =
    why.trim().length >= 10 &&
    (typed === null || (Number.isInteger(typed) && typed >= 0 && typed <= 30));
  return (
    <Card
      title={title}
      action={
        h ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setDays(h.source === 'event' ? String(h.holdDays) : '');
              setOpen(true);
            }}
          >
            Change…
          </Button>
        ) : undefined
      }
    >
      {q.isLoading ? (
        <Skeleton className="h-12 w-full" />
      ) : q.isError || !h ? (
        <p className="text-brand-ui text-text-muted">The holding period could not be loaded.</p>
      ) : (
        <dl
          className="grid grid-cols-1 gap-x-6 gap-y-2 text-brand-ui sm:grid-cols-2"
          data-testid="event-hold"
        >
          <div>
            <dt className="text-brand-meta text-text-muted">Hold</dt>
            <dd className="text-text-primary">
              {h.holdDays} {h.holdDays === 1 ? 'day' : 'days'} after the last show{' '}
              <span className="text-text-muted">
                {h.source === 'event'
                  ? '(set for this event)'
                  : `(organizer terms; platform ${h.platformHoldDays})`}
              </span>
            </dd>
          </div>
          <div>
            <dt className="text-brand-meta text-text-muted">Payable from</dt>
            <dd className="text-text-primary">
              {h.payableFrom ? recordedAt(h.payableFrom) : 'When the last show has a date'}
            </dd>
          </div>
          {h.source === 'event' && h.reason ? (
            <div className="sm:col-span-2">
              <dt className="text-brand-meta text-text-muted">
                {h.earlyRelease ? 'Early release reason' : 'Reason'}
                {h.setAt ? `, ${recordedAt(h.setAt)}` : ''}
              </dt>
              <dd className="text-text-primary">{h.reason}</dd>
            </div>
          ) : null}
        </dl>
      )}
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Change this event's holding period"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={save.isPending}>
              Cancel
            </Button>
            <Button loading={save.isPending} disabled={!valid} onClick={() => save.mutate()}>
              {early ? 'Approve early release' : 'Save'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Input
            label="Hold for (days after the last show)"
            type="number"
            min={0}
            max={30}
            value={days}
            placeholder="Use the organizer's terms"
            hint="0 to 30 days. Leave empty to use the organizer's terms."
            onChange={(e) => setDays(e.target.value)}
          />
          {early ? (
            <p className="text-brand-ui text-status-warning" data-testid="early-release-warning">
              Shorter than the platform&rsquo;s {h?.platformHoldDays}-day hold: this is an early
              release. Super admin only, with your authenticator. It does not skip bank
              verification, open disputes or duplicate checks, and the payout is recorded paid only
              after the payment provider has settled the money.
            </p>
          ) : null}
          <Textarea
            label="Reason"
            value={why}
            onChange={(e) => setWhy(e.target.value)}
            rows={3}
            required
            placeholder="Why is this event's holding period changing? Kept in the audit log."
          />
        </div>
      </Dialog>
    </Card>
  );
}
