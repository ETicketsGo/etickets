'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  api,
  Button,
  Card,
  Dialog,
  Textarea,
  errorMessage,
  money,
  useToast,
  type RemainingEventDate,
} from '@eticketsgo/web-kit';
import { reasonOk } from '@/lib/cancellation-costs';
import { CancelDecisionFields, useCancelDecision } from './cancel-decision-fields';

/**
 * The dates of a CANCELLED event that were never cancelled themselves.
 *
 * The old admin "Cancel event" marked the event cancelled and did nothing else: its dates stayed
 * on and nobody was refunded, and the ended ones have since been marked finished. Nothing decides
 * a past date automatically, so each is listed here with its paid bookings and refunds, for an
 * admin to answer: it did not take place (cancel it, every buyer gets 100% back, and who pays the
 * processing fee is decided), or it took place (keep it). Hidden when nothing is left to decide.
 */
export function RemainingDatesCard({
  eventId,
  showTime,
  onChanged,
}: {
  eventId: string;
  showTime: (iso: string) => string;
  onChanged: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = ['admin', 'event', eventId, 'remaining-dates'];
  const q = useQuery({ queryKey: key, queryFn: () => api.admin.eventRemainingDates(eventId) });
  const [deciding, setDeciding] = useState<{
    date: RemainingEventDate;
    outcome: 'NOT_HELD' | 'TOOK_PLACE';
  } | null>(null);
  const d = useCancelDecision();
  const [heldReason, setHeldReason] = useState('');

  const close = () => {
    setDeciding(null);
    d.reset();
    setHeldReason('');
  };
  const resolve = useMutation({
    mutationFn: () => {
      const { date, outcome } = deciding!;
      return api.admin.resolveEventDate(
        eventId,
        date.sessionId,
        outcome === 'NOT_HELD' ? { outcome, ...d.body() } : { outcome, reason: heldReason.trim() },
      );
    },
    onSuccess: (r) => {
      toast.push(
        r.outcome === 'NOT_HELD'
          ? 'Date cancelled. Every buyer gets a full refund request and has been told.'
          : 'Date kept as held. Its bookings stand.',
        'success',
      );
      close();
      void qc.invalidateQueries({ queryKey: key });
      onChanged();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const dates = q.data?.dates ?? [];
  if (dates.length === 0) return null;
  const ready = deciding?.outcome === 'NOT_HELD' ? d.ready : reasonOk(heldReason);

  return (
    <Card title="Dates still to decide" className="border-status-warning/40 lg:col-span-3">
      <p className="mb-3 text-brand-ui text-text-secondary">
        This event is cancelled, but these dates were not. Their buyers have not been refunded. Say
        for each one whether it took place. Nothing is decided for you.
      </p>
      <ul className="divide-y divide-border" data-testid="remaining-dates">
        {dates.map((date) => (
          <li
            key={date.sessionId}
            className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="text-brand-ui text-text-primary">
              <p className="font-medium">
                {showTime(date.startsAt)}
                <span className="ml-2 text-brand-meta text-text-muted">
                  {date.past ? 'Already passed' : 'Still to come'}
                </span>
              </p>
              <p className="text-brand-meta text-text-secondary">
                {date.paidBookings} paid booking{date.paidBookings === 1 ? '' : 's'}
                {date.paidTotals.length > 0
                  ? `, ${date.paidTotals.map((t) => money(t.amountMinor, t.currency)).join(' + ')}`
                  : ''}
                {date.cashBookings > 0 ? ` (${date.cashBookings} paid in cash)` : ''}
                {' - '}
                {date.refunds} refund{date.refunds === 1 ? '' : 's'}
                {date.refundsOpen > 0 ? `, ${date.refundsOpen} open` : ''}
              </p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button variant="danger" onClick={() => setDeciding({ date, outcome: 'NOT_HELD' })}>
                Did not take place
              </Button>
              {date.past ? (
                <Button
                  variant="outline"
                  onClick={() => setDeciding({ date, outcome: 'TOOK_PLACE' })}
                >
                  It took place
                </Button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>

      <Dialog
        open={deciding !== null}
        onClose={close}
        title={
          deciding?.outcome === 'TOOK_PLACE'
            ? 'Keep this date as held?'
            : 'Cancel this date and refund every buyer?'
        }
        footer={
          <>
            <Button variant="outline" onClick={close}>
              Back
            </Button>
            <Button
              variant={deciding?.outcome === 'TOOK_PLACE' ? 'primary' : 'danger'}
              loading={resolve.isPending}
              disabled={!ready}
              onClick={() => resolve.mutate()}
            >
              {deciding?.outcome === 'TOOK_PLACE' ? 'Keep the date' : 'Cancel and refund'}
            </Button>
          </>
        }
      >
        {deciding ? (
          <div className="space-y-4">
            <p className="text-brand-ui text-text-secondary">
              {showTime(deciding.date.startsAt)}: {deciding.date.paidBookings} paid booking
              {deciding.date.paidBookings === 1 ? '' : 's'}.{' '}
              {deciding.outcome === 'TOOK_PLACE'
                ? 'The bookings stand and nobody is refunded. This is decided once.'
                : 'Every buyer gets back everything they paid, and is told. This cannot be undone.'}
            </p>
            {deciding.outcome === 'NOT_HELD' ? (
              <CancelDecisionFields d={d} name="date" />
            ) : (
              <Textarea
                label="Reason"
                value={heldReason}
                maxLength={500}
                rows={3}
                placeholder="How you know it took place, e.g. gate scans"
                hint="At least 10 characters. Stored with the date and in the audit log."
                onChange={(e) => setHeldReason(e.target.value)}
              />
            )}
          </div>
        ) : null}
      </Dialog>
    </Card>
  );
}
