'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  Button,
  Dialog,
  StatusPill,
  Textarea,
  errorMessage,
  money,
  useToast,
  type DiscrepancyRow,
  type LateCaptureRow,
  type LateCaptureState,
  type PillTone,
} from '@eticketsgo/web-kit';

/**
 * A customer's money that no booking took, inside its finance item.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
 * 2026-11-25: a customer paid ₹712.98 after their hold lapsed. This queue showed the item with
 * a Resolve button, Resolve was pressed, and the item said "Resolved" while the money was still
 * held and nothing was going to return it. "Resolved" was a claim nobody could check.
 *
 * So a customer-money item now shows what actually happened - the provider payment, the booking,
 * the refund and its status at the provider - and the actions that change it: refund in full,
 * issue the tickets when that is still safe, or ask the provider again. It is resolved only by
 * provider evidence, which the API records on the item.
 */

export const MONEY_HELD_TYPES = ['PAYMENT_MISSING_INTERNALLY', 'DUPLICATE_CAPTURE'];

const STATE_LABEL: Record<LateCaptureState, string> = {
  DETECTED: 'Checking with the provider',
  AWAITING_DECISION: 'Your decision is needed',
  RESTORED: 'Booking restored, tickets issued',
  REFUND_SENDING: 'Refund being sent',
  REFUND_PENDING: 'Refund on its way',
  REFUND_PROCESSED: 'Refunded in full',
  REFUND_FAILED: 'Refund failed',
  MANUAL_REVIEW: 'Needs a person',
};

const STATE_TONE: Record<LateCaptureState, PillTone> = {
  DETECTED: 'info',
  AWAITING_DECISION: 'warning',
  RESTORED: 'success',
  REFUND_SENDING: 'info',
  REFUND_PENDING: 'info',
  REFUND_PROCESSED: 'success',
  REFUND_FAILED: 'error',
  MANUAL_REVIEW: 'error',
};

const DECIDABLE: LateCaptureState[] = ['AWAITING_DECISION', 'MANUAL_REVIEW', 'REFUND_FAILED'];

export function LatePaymentPanel({ row, mayAct }: { row: DiscrepancyRow; mayAct: boolean }) {
  const qc = useQueryClient();
  const { push } = useToast();
  const [deciding, setDeciding] = useState<null | 'REFUND' | 'RESTORE'>(null);
  const [reason, setReason] = useState('');
  const key = ['admin', 'late-capture', row.id];
  const lc = useQuery({
    queryKey: key,
    queryFn: () => api.admin.finance.lateCaptures.forDiscrepancy(row.id),
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: key });
    void qc.invalidateQueries({ queryKey: ['admin', 'discrepancies'] });
    void qc.invalidateQueries({ queryKey: ['admin', 'resolved-without-evidence'] });
  };
  const start = useMutation({
    mutationFn: () => api.admin.finance.lateCaptures.start(row.id),
    onSuccess: () => {
      push(
        'Recovery started. The payment is being checked with the provider; nothing has been sent.',
        'success',
      );
      refresh();
    },
    onError: (e) => push(errorMessage(e), 'error'),
  });
  const recheck = useMutation({
    mutationFn: (id: string) => api.admin.finance.lateCaptures.recheck(id),
    onSuccess: () => {
      push('Checked with the provider.', 'success');
      refresh();
    },
    onError: (e) => push(errorMessage(e), 'error'),
  });
  const decide = useMutation({
    mutationFn: (v: { id: string; decision: 'REFUND' | 'RESTORE'; reason: string }) =>
      api.admin.finance.lateCaptures.decide(v.id, v.decision, v.reason),
    onSuccess: (r) => {
      push(STATE_LABEL[r.state], 'success');
      setDeciding(null);
      setReason('');
      refresh();
    },
    onError: (e) => push(errorMessage(e), 'error'),
  });

  if (lc.isLoading) return <p className="text-caption text-text-muted">Loading the payment…</p>;
  const c: LateCaptureRow | null | undefined = lc.data;

  if (!c) {
    return (
      <div className="rounded-md border border-border-subtle p-3 text-caption">
        <p className="text-text-secondary">
          This customer payment has no recovery record yet (it arrived before recovery existed).
          Start one to check it with the provider. Nothing is refunded until you decide.
        </p>
        {mayAct && (
          <Button
            size="sm"
            className="mt-2"
            onClick={() => start.mutate()}
            loading={start.isPending}
          >
            Start recovery
          </Button>
        )}
      </div>
    );
  }

  const facts: Array<[string, string]> = [
    ['Provider payment', `${c.provider} · ${c.providerPaymentId}`],
    ['Booking', c.bookingId],
    ['Amount held', money(c.amountMinor, c.currency)],
    [
      'Refund',
      c.providerRefundId
        ? `${c.providerRefundId} · ${c.providerRefundStatus ?? 'unknown'} · ${money(c.refundedMinor, c.currency)}`
        : 'None at the provider',
    ],
    [
      'Customer told',
      c.notifiedStages.length
        ? c.notifiedStages.join(', ').toLowerCase().replace(/_/g, ' ')
        : 'Not yet',
    ],
  ];
  const recommendsRestore = /issue the tickets/i.test(c.stateReason ?? '');

  return (
    <div className="space-y-2 rounded-md border border-border-subtle p-3 text-caption">
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill tone={STATE_TONE[c.state]}>{STATE_LABEL[c.state]}</StatusPill>
        {c.kind === 'DUPLICATE_CAPTURE' && <span className="text-text-muted">Second charge</span>}
      </div>
      {c.stateReason && <p className="text-text-secondary">{c.stateReason}</p>}
      {c.lastError && <p className="text-text-muted">Last provider error: {c.lastError}</p>}
      <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
        {facts.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-text-muted">{k}</dt>
            <dd className="break-all text-text-primary">{v}</dd>
          </div>
        ))}
      </dl>
      {mayAct && (
        <div className="flex flex-wrap gap-2 pt-1">
          {DECIDABLE.includes(c.state) && (
            <Button size="sm" onClick={() => setDeciding('REFUND')}>
              {c.state === 'REFUND_FAILED' ? 'Retry refund' : 'Refund in full'}
            </Button>
          )}
          {DECIDABLE.includes(c.state) && c.kind === 'UNPAYABLE_BOOKING' && recommendsRestore && (
            <Button size="sm" variant="secondary" onClick={() => setDeciding('RESTORE')}>
              Issue the tickets
            </Button>
          )}
          {c.state !== 'RESTORED' && c.state !== 'REFUND_PROCESSED' && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => recheck.mutate(c.id)}
              loading={recheck.isPending}
            >
              Check with {c.provider} now
            </Button>
          )}
        </div>
      )}

      <Dialog
        open={deciding !== null}
        onClose={() => setDeciding(null)}
        title={deciding === 'RESTORE' ? 'Issue the tickets' : 'Refund in full'}
        description={
          deciding === 'RESTORE'
            ? 'The booking is put back and confirmed with this payment, if its tickets are still available. Otherwise nothing changes.'
            : `${money(c.amountMinor, c.currency)} goes back to the customer, fees included. The provider is checked first, so a refund already made in its dashboard is never repeated.`
        }
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setDeciding(null)}>
              Cancel
            </Button>
            <Button
              disabled={reason.trim().length < 10}
              loading={decide.isPending}
              onClick={() =>
                deciding && decide.mutate({ id: c.id, decision: deciding, reason: reason.trim() })
              }
            >
              {deciding === 'RESTORE' ? 'Issue the tickets' : 'Refund now'}
            </Button>
          </div>
        }
      >
        <Textarea
          label="Why (kept in the audit log)"
          hint="At least 10 characters. You will be asked for a fresh authenticator code."
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={3}
        />
      </Dialog>
    </div>
  );
}
