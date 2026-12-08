'use client';

/*
  ── A PAYMENT ALREADY MADE OUTSIDE THE CONSOLE ───────────────────────────────────────────
  Shown on a payout recorded from an external payment (UPI, PhonePe, a bank transfer made by the
  owner): the evidence as recorded, the receipt, whose money it was, and - for an owner-funded
  advance - whether the company has paid the owner back. Recording is never sending; the
  provider's settlement of the buyers' payments is shown separately and is not implied by this.
*/
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import {
  api,
  Badge,
  Button,
  Card,
  Dialog,
  EXTERNAL_PAYOUT_METHOD_LABEL,
  Input,
  errorMessage,
  money,
  recordedAt,
  useAuthUser,
  useToast,
  type PayoutDetail,
} from '@eticketsgo/web-kit';
import { useHolds } from '@/lib/capabilities';

/** Super Admin with the payout-execute duty: who may record external payments. */
export function useMayRecordExternal(): boolean {
  const { user } = useAuthUser();
  const execute = useHolds('PAYOUT_EXECUTE');
  return execute && !!user?.roles?.includes('SUPER_ADMIN');
}

export function ExternalPaymentCard({ payout }: { payout: PayoutDetail }) {
  const ext = payout.external;
  const qc = useQueryClient();
  const toast = useToast();
  const mayRecord = useMayRecordExternal();
  const [open, setOpen] = useState(false);
  const [reference, setReference] = useState('');
  const [date, setDate] = useState('');
  const reimburse = useMutation({
    mutationFn: () =>
      api.admin.recordExternalReimbursement(payout.id, {
        reference: reference.trim(),
        reimbursedAt: new Date(date).toISOString(),
      }),
    onSuccess: () => {
      setOpen(false);
      toast.push('Reimbursement recorded.', 'success');
      void qc.invalidateQueries({ queryKey: ['admin', 'payout', payout.id] });
      void qc.invalidateQueries({ queryKey: ['admin', 'payouts'] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });
  if (!ext) return null;
  const method =
    ext.method === 'OTHER' && ext.methodDetail
      ? `Other (${ext.methodDetail})`
      : EXTERNAL_PAYOUT_METHOD_LABEL[ext.method];
  const owner = ext.fundingSource === 'OWNER_FUNDED';
  const rows: Array<[string, string]> = [
    ['Paid by', method],
    ['Transaction reference', ext.reference],
    ['Paid on', recordedAt(ext.paidAt)],
    ['Amount', money(ext.amountMinor, ext.currency)],
    ['To', `${ext.beneficiaryName} · ${ext.beneficiaryAccount}`],
    ['Whose money', owner ? "The owner's own (an advance)" : "The company's"],
    ['Why', ext.reason],
    ['Recorded', recordedAt(ext.recordedAt)],
  ];
  return (
    <Card
      title="Paid outside the console"
      action={
        <span className="flex items-center gap-2">
          <Badge tone="info">{method}</Badge>
          {owner ? (
            ext.reimbursedAt ? (
              <Badge tone="success">Owner reimbursed</Badge>
            ) : (
              <Badge tone="warning">Owed to the owner</Badge>
            )
          ) : null}
        </span>
      }
    >
      <div className="space-y-3 text-brand-ui" data-testid="external-payment">
        <p className="text-text-secondary">
          This payout records a payment that had <strong>already been made</strong> outside
          ETicketsGo. Nothing was sent from here. Its bookings are paid and will not be included in
          any later payout.
        </p>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt className="text-brand-meta text-text-muted">{k}</dt>
              <dd className="break-words text-text-primary">{v}</dd>
            </div>
          ))}
        </dl>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void api.admin
                .downloadExternalPayoutReceipt(payout.id)
                .catch((e) => toast.push(errorMessage(e), 'error'))
            }
          >
            Download receipt
          </Button>
          <span className="text-brand-meta text-text-muted">
            {ext.receipt.fileName} · SHA-256 {ext.receipt.sha256.slice(0, 12)}…
          </span>
        </div>
        {payout.funds && !payout.funds.proven ? (
          <p className="text-brand-meta text-text-muted" data-testid="external-provider-pending">
            The payment provider has not yet paid the platform for{' '}
            {money(payout.funds.waitingMinor, payout.currency)} of the buyers&rsquo; payments behind
            it ({payout.funds.settledCount} of {payout.funds.paymentCount} settled). That is tracked
            separately and is not affected by this record.
          </p>
        ) : null}
        {owner ? (
          ext.reimbursedAt ? (
            <p className="text-brand-meta text-text-muted">
              Paid back to the owner {recordedAt(ext.reimbursedAt)}
              {ext.reimbursementReference ? `, reference ${ext.reimbursementReference}` : ''}.
            </p>
          ) : mayRecord ? (
            <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
              Record reimbursement to the owner…
            </Button>
          ) : null
        ) : null}
      </div>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Record that the owner was paid back"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              loading={reimburse.isPending}
              disabled={reference.trim().length < 3 || !date}
              onClick={() => reimburse.mutate()}
            >
              Record reimbursement
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-brand-ui text-text-secondary">
            The company has paid the owner back {money(ext.amountMinor, ext.currency)}. This can be
            recorded once.
          </p>
          <Input
            label="Reimbursement reference"
            value={reference}
            onChange={(e) => setReference(e.target.value)}
          />
          <Input
            label="Date paid back"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
      </Dialog>
    </Card>
  );
}

/** Owner-funded advances: what the company still owes the owner. Shown only when there are any. */
export function OwnerAdvancesCard() {
  const q = useQuery({
    queryKey: ['admin', 'payouts', 'owner-advances'],
    queryFn: () => api.admin.ownerAdvances(),
  });
  const data = q.data;
  if (!data || data.advances.length === 0) return null;
  const open = data.advances.filter((a) => !a.reimbursedAt);
  return (
    <div data-testid="owner-advances">
      <Card
        title="Owner-funded advances"
        action={
          data.outstanding.length ? (
            <Badge tone="warning">
              Owed to the owner{' '}
              {data.outstanding.map((o) => money(o.amountMinor, o.currency)).join(' + ')}
            </Badge>
          ) : (
            <Badge tone="success">All reimbursed</Badge>
          )
        }
      >
        <p className="mb-2 text-brand-ui text-text-secondary">
          Payments to organizers made from the owner&rsquo;s own money and recorded here. Each is
          owed back to the owner until its reimbursement is recorded on the payout.
        </p>
        <ul className="divide-y divide-border text-brand-ui">
          {(open.length ? open : data.advances.slice(0, 5)).map((a) => (
            <li key={a.payoutId} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <Link
                href={`/admin/payouts/${a.payoutId}`}
                className="font-medium text-action-primary hover:underline"
              >
                {money(a.amountMinor, a.currency)} to {a.organizationName}
              </Link>
              <span className="text-text-secondary">
                {EXTERNAL_PAYOUT_METHOD_LABEL[a.method]} · {recordedAt(a.paidAt)} ·{' '}
                {a.reimbursedAt ? `reimbursed ${recordedAt(a.reimbursedAt)}` : 'not yet reimbursed'}
              </span>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
