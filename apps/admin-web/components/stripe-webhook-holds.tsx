'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  api,
  Button,
  Card,
  Dialog,
  StatusPill,
  Textarea,
  errorMessage,
  useAuthUser,
  useToast,
  type BlockingWebhookRow,
} from '@eticketsgo/web-kit';

type Action = 'retry' | 'review';

const COPY: Record<Action, { title: string; body: string; confirm: string }> = {
  retry: {
    title: 'Run this Stripe event again?',
    body: 'It goes through the normal webhook handling again with fresh attempts. If it is processed, it stops holding the earnings sweep. If it fails again, the error shows here.',
    confirm: 'Retry',
  },
  review: {
    title: 'Mark this Stripe event reviewed?',
    body: 'The event is closed WITHOUT being applied. Do this only after checking it in Stripe and our records (for example the booking was deleted, or it is an event type we do not use). The earnings sweep stops waiting for it. For a payment, refund, dispute or transfer event it is allowed only when Stripe and our records already agree; otherwise use Retry.',
    confirm: 'Mark reviewed',
  },
};

/**
 * Stripe webhook events that hold the platform earnings sweep (failed, dead-lettered, or not
 * handled in time), with the two ways to clear each: Retry, or Mark reviewed. Both are Super
 * Admin only, ask for a fresh authenticator code (the shared step-up dialog) and a reason, and
 * are audited. Other admins see the list without the buttons. ASCII only.
 */
export function StripeWebhookHolds({ rows }: { rows: BlockingWebhookRow[] }) {
  const { user } = useAuthUser();
  const toast = useToast();
  const qc = useQueryClient();
  const [target, setTarget] = useState<{ row: BlockingWebhookRow; action: Action } | null>(null);
  const [reason, setReason] = useState('');
  const superAdmin = !!user?.roles.includes('SUPER_ADMIN');

  const run = useMutation({
    mutationFn: async (t: { row: BlockingWebhookRow; action: Action }) => {
      const why = reason.trim();
      if (t.action === 'retry') return api.admin.finance.webhooks.retry(t.row.id, why);
      return api.admin.finance.webhooks.markReviewed(t.row.id, why);
    },
    onSuccess: (r, t) => {
      const status = r.processingStatus;
      toast.push(
        t.action === 'review'
          ? 'Event marked reviewed. The sweep no longer waits for it.'
          : status === 'PROCESSED' || status === 'IGNORED'
            ? 'Event processed. The sweep no longer waits for it.'
            : 'Event failed again. The error is shown in the list.',
        t.action === 'retry' && status !== 'PROCESSED' && status !== 'IGNORED'
          ? 'error'
          : 'success',
      );
      setTarget(null);
      setReason('');
      void qc.invalidateQueries({ queryKey: ['admin', 'money-position'] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  if (!rows.length) return null;
  const copy = target ? COPY[target.action] : null;

  return (
    <Card title="Stripe events holding the earnings sweep">
      <p id="sweep-webhooks" className="text-brand-meta text-text-secondary">
        The sweep pays nothing while these are open: a payment Stripe reported but we have not
        recorded would otherwise look like company money.
      </p>
      <ul className="divide-y divide-border text-brand-body">
        {rows.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
            <span className="font-mono text-brand-meta text-text-primary">{r.providerEventId}</span>
            <span className="text-text-secondary">{r.eventType}</span>
            <StatusPill tone={r.processingStatus === 'DEAD_LETTER' ? 'error' : 'warning'}>
              {r.processingStatus === 'DEAD_LETTER'
                ? 'Gave up'
                : r.processingStatus === 'FAILED'
                  ? 'Failed, retrying'
                  : 'Not handled yet'}
            </StatusPill>
            <span className="text-brand-meta text-text-muted">
              {new Date(r.createdAt).toISOString().slice(0, 16).replace('T', ' ')} UTC, attempts{' '}
              {r.attempts}
            </span>
            {superAdmin && (
              <span className="ml-auto flex gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setTarget({ row: r, action: 'retry' })}
                >
                  Retry
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setTarget({ row: r, action: 'review' })}
                >
                  Mark reviewed
                </Button>
              </span>
            )}
            {r.errorMessage && (
              <span className="w-full text-brand-meta text-text-muted">{r.errorMessage}</span>
            )}
          </li>
        ))}
      </ul>
      <Dialog
        open={target !== null}
        onClose={() => setTarget(null)}
        title={copy?.title ?? ''}
        footer={
          <>
            <Button variant="outline" onClick={() => setTarget(null)}>
              Cancel
            </Button>
            <Button
              variant={target?.action === 'review' ? 'danger' : 'primary'}
              loading={run.isPending}
              disabled={reason.trim().length < 3}
              onClick={() => target && run.mutate(target)}
            >
              {copy?.confirm}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-brand-ui text-text-secondary">{copy?.body}</p>
          <p className="font-mono text-brand-meta text-text-primary">
            {target?.row.providerEventId} ({target?.row.eventType})
          </p>
          <Textarea
            label="Why?"
            rows={3}
            maxLength={500}
            value={reason}
            hint="Recorded in the audit log with your name."
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
      </Dialog>
    </Card>
  );
}
