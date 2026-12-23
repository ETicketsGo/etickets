'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  api,
  Badge,
  Button,
  ButtonLink,
  Card,
  Dialog,
  EmptyState,
  ErrorState,
  PageHeader,
  Select,
  Skeleton,
  Textarea,
  errorMessage,
  recordedAt,
  useAuthUser,
  useToast,
  type AdminPaymentModelRequests,
  type BadgeTone,
  type PaymentModelRequestStatusValue,
} from '@eticketsgo/web-kit';
import { useHolds } from '@/lib/capabilities';

/**
 * Organizer payment model requests: "Earlier payouts" or "Collect payments directly".
 *
 * ── A DECISION, NOT A SWITCH ───────────────────────────────────────────────────────
 * Approving records the decision and nothing else. No payment, settlement, payout or fee code
 * reads it; the organizer stays on the standard model (paid after the event) until a model is
 * switched on after testing with the payment provider (docs/finance/DIRECT-ORGANIZER-PAYMENTS.md).
 * Approve and reject need an active Super Admin (checked against the database), a reason and a
 * fresh second factor, and are written to the audit log.
 */

const NOT_SWITCHED_ON =
  'Approved - not switched on yet. We switch it on after testing with your payment provider.';

const TONE: Record<PaymentModelRequestStatusValue, BadgeTone> = {
  PENDING: 'warning',
  APPROVED: 'success',
  REJECTED: 'neutral',
  WITHDRAWN: 'neutral',
};
const STATUS_WORDS: Record<PaymentModelRequestStatusValue, string> = {
  PENDING: 'Waiting',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  WITHDRAWN: 'Withdrawn',
};

type Row = AdminPaymentModelRequests['data'][number];

export default function PaymentModelRequestsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const { user } = useAuthUser();
  const mayDecide = useHolds('PAYOUT_EXECUTE') && !!user?.roles?.includes('SUPER_ADMIN');
  const [status, setStatus] = useState<PaymentModelRequestStatusValue | ''>('PENDING');
  const [deciding, setDeciding] = useState<{ row: Row; decision: 'approve' | 'reject' } | null>(
    null,
  );
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | undefined>();

  const q = useQuery({
    queryKey: ['admin-payment-model-requests', status],
    queryFn: () => api.admin.settlements.paymentModelRequests(status || undefined),
  });

  const decide = useMutation({
    mutationFn: () =>
      api.admin.settlements.decidePaymentModelRequest(
        deciding!.row.id,
        deciding!.decision,
        reason.trim(),
      ),
    onSuccess: () => {
      toast.push(
        deciding?.decision === 'approve'
          ? 'Approved. Nothing is switched on yet.'
          : 'Request rejected.',
        'success',
      );
      setDeciding(null);
      qc.invalidateQueries({ queryKey: ['admin-payment-model-requests'] });
    },
    onError: (e) => setError(errorMessage(e)),
  });

  const rows = q.data?.data ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Payment model requests"
        description="Organizers asking for earlier payouts or to collect payments directly. Approving records the decision only: the organizer stays on the standard model (paid after the event) until it is switched on after testing with the payment provider."
        action={
          <ButtonLink href="/admin/payouts" variant="outline">
            Back to payouts
          </ButtonLink>
        }
      />

      {q.data && !q.data.enabled ? (
        <Card padding="md">
          <p className="text-brand-ui text-text-secondary" data-testid="pmr-flag-off">
            Requests are switched off on this platform (ORGANIZER_PAYMENT_MODEL_REQUESTS_ENABLED).
            Organizers do not see the option, and decisions cannot be made.
          </p>
        </Card>
      ) : null}

      <div className="max-w-xs">
        <Select
          id="pmr-status"
          label="Show"
          value={status}
          onChange={(e) => setStatus(e.target.value as PaymentModelRequestStatusValue | '')}
        >
          <option value="PENDING">Waiting for a decision</option>
          <option value="APPROVED">Approved</option>
          <option value="REJECTED">Rejected</option>
          <option value="WITHDRAWN">Withdrawn</option>
          <option value="">All</option>
        </Select>
      </div>

      {q.isLoading ? (
        <Skeleton className="h-32" />
      ) : q.isError ? (
        <ErrorState message="We could not load requests." onRetry={() => q.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState title="No requests here" hint="Organizers ask from their Payouts page." />
      ) : (
        <div className="space-y-3" data-testid="pmr-list">
          {rows.map((r) => (
            <Card key={r.id} padding="md">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <p className="font-medium text-text-primary">
                    {r.organizationName}
                    <span className="text-text-muted"> - {r.kindLabel}</span>
                  </p>
                  <p className="text-brand-meta text-text-secondary">
                    {r.country ? `${r.country} - ` : ''}Asked {recordedAt(r.requestedAt)}
                  </p>
                  <p className="max-w-prose text-brand-ui text-text-primary">
                    &quot;{r.reason}&quot;
                  </p>
                  {r.eligibilityAtRequest ? (
                    <ul className="text-brand-meta text-text-secondary">
                      {r.eligibilityAtRequest.checks.map((c) => (
                        <li key={c.code}>
                          {c.ok ? 'Yes' : 'No'}: {c.label}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {r.status === 'APPROVED' ? (
                    <p className="text-brand-meta font-medium text-text-primary">
                      {NOT_SWITCHED_ON}
                    </p>
                  ) : null}
                  {r.decisionReason ? (
                    <p className="text-brand-meta text-text-secondary">
                      Decision reason: {r.decisionReason}
                    </p>
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-col items-end gap-2">
                  <Badge tone={TONE[r.status]}>{STATUS_WORDS[r.status]}</Badge>
                  {r.status === 'PENDING' && mayDecide && q.data?.enabled ? (
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        onClick={() => {
                          setDeciding({ row: r, decision: 'approve' });
                          setReason('');
                          setError(undefined);
                        }}
                      >
                        Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setDeciding({ row: r, decision: 'reject' });
                          setReason('');
                          setError(undefined);
                        }}
                      >
                        Reject
                      </Button>
                    </div>
                  ) : null}
                </div>
              </div>
            </Card>
          ))}
          {!mayDecide ? (
            <p className="text-brand-meta text-text-muted">
              Only an active Super Admin with the Payout execute duty can approve or reject.
            </p>
          ) : null}
        </div>
      )}

      <Dialog
        open={deciding !== null}
        onClose={() => setDeciding(null)}
        title={
          deciding?.decision === 'approve'
            ? `Approve: ${deciding.row.kindLabel}`
            : `Reject: ${deciding?.row.kindLabel ?? ''}`
        }
      >
        <div className="space-y-4" data-testid="pmr-decision">
          <p className="text-brand-control text-text-secondary">
            {deciding?.row.organizationName}.{' '}
            {deciding?.decision === 'approve'
              ? 'This records your approval only. Nothing about how this organizer is paid changes until it is switched on after testing with the payment provider.'
              : 'The organizer sees that the request was not approved, with your reason.'}
          </p>
          <Textarea
            id="pmr-reason"
            label="Reason (required)"
            hint="At least 10 characters. Kept in the audit log; the organizer sees it."
            rows={3}
            maxLength={500}
            value={reason}
            error={error}
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setDeciding(null)}>
              Cancel
            </Button>
            <Button
              variant={deciding?.decision === 'approve' ? 'primary' : 'danger'}
              loading={decide.isPending}
              onClick={() => {
                if (reason.trim().length < 10) {
                  setError('Say why, in at least 10 characters.');
                  return;
                }
                decide.mutate();
              }}
            >
              {deciding?.decision === 'approve' ? 'Approve' : 'Reject'}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
