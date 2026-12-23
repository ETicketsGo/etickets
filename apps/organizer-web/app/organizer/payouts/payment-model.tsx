'use client';

/*
  ── HOW YOU GET PAID ────────────────────────────────────────────────────────────────────
  The organizer's current payment model (always "Paid after your event (standard)" today) and a
  way to ASK for a different one. A request is reviewed by ETicketsGo; an approval is recorded
  and NOT switched on - money keeps flowing the standard way until a model is tested with the
  payment provider. Hidden entirely while the platform flag is off.
*/
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { CheckCircle2, XCircle } from 'lucide-react';
import {
  api,
  Badge,
  Button,
  Card,
  Dialog,
  Textarea,
  errorMessage,
  recordedAt,
  useToast,
  type BadgeTone,
  type PaymentModelKindValue,
  type PaymentModelRequestView,
} from '@eticketsgo/web-kit';
import { useOrg } from '@/components/org-context';

const OPTIONS: Array<{ kind: PaymentModelKindValue; title: string; body: string }> = [
  {
    kind: 'EARLIER_PAYOUTS',
    title: 'Earlier payouts',
    body: 'ETicketsGo still collects every payment and handles refunds, but your share is sent to your payout account sooner, before the event.',
  },
  {
    kind: 'DIRECT_COLLECTION',
    title: 'Collect payments directly',
    body: 'Payments are taken in your own name through your payment provider account. ETicketsGo still checks every booking and keeps its fee.',
  },
];

const TONE: Record<PaymentModelRequestView['status'], BadgeTone> = {
  PENDING: 'info',
  APPROVED: 'success',
  REJECTED: 'neutral',
  WITHDRAWN: 'neutral',
};

export function PaymentModel({ orgId }: { orgId: string }) {
  const { can } = useOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const [asking, setAsking] = useState<PaymentModelKindValue | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | undefined>();

  const q = useQuery({
    queryKey: ['org-payment-model', orgId],
    queryFn: () => api.organizerPayments.paymentModel(orgId),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['org-payment-model', orgId] });

  const send = useMutation({
    mutationFn: () =>
      api.organizerPayments.requestPaymentModel(orgId, { kind: asking!, reason: reason.trim() }),
    onSuccess: () => {
      toast.push('Request sent. We will review it and let you know.', 'success');
      setAsking(null);
      setReason('');
      refresh();
    },
    onError: (e) => setError(errorMessage(e)),
  });
  const withdraw = useMutation({
    mutationFn: (id: string) => api.organizerPayments.withdrawPaymentModel(orgId, id),
    onSuccess: () => {
      toast.push('Request withdrawn.', 'success');
      refresh();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const view = q.data;
  if (!view || !view.enabled) return null;
  const { eligibility, openRequest, requests } = view;
  const approved = requests.filter((r) => r.status === 'APPROVED');
  const latestClosed = requests.find((r) => r.status === 'REJECTED');
  const option = OPTIONS.find((o) => o.kind === asking);

  return (
    <div data-testid="payment-model">
      <Card title="How you get paid">
        <div className="space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 max-w-prose space-y-1">
              <p className="font-medium text-text-primary">{view.currentModel.label}</p>
              <p className="text-brand-meta text-text-secondary">{view.currentModel.description}</p>
            </div>
            <Badge tone="success">Current</Badge>
          </div>

          {approved.map((r) => (
            <div
              key={r.id}
              className="rounded-md border border-border p-3"
              data-testid="payment-model-approved"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium text-text-primary">{r.kindLabel}</p>
                <Badge tone="success">Approved</Badge>
              </div>
              <p className="mt-1 text-brand-meta text-text-secondary">{r.statusText}</p>
              {can.ownerActions ? (
                <Button
                  className="mt-2"
                  size="sm"
                  variant="outline"
                  loading={withdraw.isPending}
                  onClick={() => withdraw.mutate(r.id)}
                >
                  Withdraw
                </Button>
              ) : null}
            </div>
          ))}

          {openRequest ? (
            <div className="rounded-md border border-border p-3" data-testid="payment-model-open">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium text-text-primary">
                  You asked for: {openRequest.kindLabel}
                </p>
                <Badge tone={TONE[openRequest.status]}>Waiting for review</Badge>
              </div>
              <p className="mt-1 text-brand-meta text-text-secondary">
                Sent {recordedAt(openRequest.requestedAt)}. {openRequest.statusText}
              </p>
              {can.ownerActions ? (
                <Button
                  className="mt-2"
                  size="sm"
                  variant="outline"
                  loading={withdraw.isPending}
                  onClick={() => withdraw.mutate(openRequest.id)}
                >
                  Withdraw request
                </Button>
              ) : null}
            </div>
          ) : (
            <>
              <div>
                <p className="text-brand-ui font-medium text-text-primary">
                  Want to be paid differently?
                </p>
                <p className="text-brand-meta text-text-secondary">
                  You can ask for one of these. ETicketsGo reviews every request.
                </p>
              </div>
              <ul className="space-y-1" data-testid="payment-model-eligibility">
                {eligibility.checks.map((c) => (
                  <li key={c.code} className="flex items-start gap-2 text-brand-meta">
                    {c.ok ? (
                      <CheckCircle2
                        className="mt-0.5 h-4 w-4 shrink-0 text-status-success"
                        aria-hidden
                      />
                    ) : (
                      <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-text-muted" aria-hidden />
                    )}
                    <span className={c.ok ? 'text-text-secondary' : 'text-text-primary'}>
                      <span className="sr-only">{c.ok ? 'Done: ' : 'Not yet: '}</span>
                      {c.label}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {OPTIONS.map((o) => {
                  const already = approved.some((r) => r.kind === o.kind);
                  return (
                    <div key={o.kind} className="flex flex-col rounded-md border border-border p-3">
                      <p className="font-medium text-text-primary">{o.title}</p>
                      <p className="mt-1 flex-1 text-brand-meta text-text-secondary">{o.body}</p>
                      <Button
                        className="mt-3 self-start"
                        size="sm"
                        variant="outline"
                        disabled={!eligibility.eligible || !can.ownerActions || already}
                        onClick={() => {
                          setAsking(o.kind);
                          setReason('');
                          setError(undefined);
                        }}
                      >
                        {already ? 'Already approved' : 'Ask for this'}
                      </Button>
                    </div>
                  );
                })}
              </div>
              {!can.ownerActions ? (
                <p className="text-brand-meta text-text-muted">
                  Only the organization owner can ask for a change.
                </p>
              ) : null}
            </>
          )}

          {latestClosed && !openRequest ? (
            <p className="text-brand-meta text-text-muted">
              Your last request ({latestClosed.kindLabel}) was not approved
              {latestClosed.decisionReason ? `: ${latestClosed.decisionReason}` : '.'}
            </p>
          ) : null}
        </div>
      </Card>

      <Dialog
        open={asking !== null}
        onClose={() => setAsking(null)}
        title={option ? `Ask for: ${option.title}` : 'Ask for a change'}
      >
        <div className="space-y-4" data-testid="payment-model-form">
          <p className="text-brand-control text-text-secondary">{option?.body}</p>
          <Textarea
            id="payment-model-reason"
            label="Why do you need this?"
            hint="A sentence or two is enough, for example how often you run events."
            rows={3}
            maxLength={500}
            value={reason}
            error={error}
            onChange={(e) => setReason(e.target.value)}
          />
          <p className="text-brand-meta text-text-muted">
            Nothing changes until we approve it and switch it on after testing with your payment
            provider. Until then you are paid after your event, as now.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setAsking(null)}>
              Cancel
            </Button>
            <Button
              loading={send.isPending}
              onClick={() => {
                if (reason.trim().length < 10) {
                  setError('Tell us why, in at least 10 characters.');
                  return;
                }
                send.mutate();
              }}
            >
              Send request
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
