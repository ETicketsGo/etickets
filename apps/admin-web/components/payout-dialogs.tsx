'use client';

/*
  Recording a payout as paid, and recording that one failed. One component for the Payouts list
  and the payout's own page, so the controls cannot drift apart between them.

  The controls are unchanged from the list they came from: the amount is typed again and must
  match, the bank reference is asked for, and where the viewer verified the bank account the
  sole-operator attestation is required (the API decides; recent MFA is enforced there too).
  What is new is said before anything is typed: recording does not send money, and where the
  money should have gone (the destination, masked).
*/
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  api,
  Button,
  Dialog,
  Input,
  Textarea,
  errorMessage,
  money,
  useAuthUser,
  useToast,
  type Payout,
} from '@eticketsgo/web-kit';
import { typedAmountToMinor, verifiedByViewer } from '../lib/payout-amount';

/** "HDFC Bank, IFSC HDFC0000001, account ending 8083, Sana Rao" - never the full number. */
export function destinationWords(
  a:
    | { bankName: string; bankCode: string; accountLast4: string; holderName?: string }
    | null
    | undefined,
) {
  if (!a) return null;
  return `${a.bankName}, ${a.bankCode}, account ending ${a.accountLast4}${
    a.holderName ? `, ${a.holderName}` : ''
  }`;
}

function invalidatePayouts(qc: ReturnType<typeof useQueryClient>, id: string) {
  void qc.invalidateQueries({ queryKey: ['admin', 'payouts'] });
  void qc.invalidateQueries({ queryKey: ['admin', 'payout', id] });
  void qc.invalidateQueries({ queryKey: ['admin', 'settlement'] });
}

export function MarkPaidDialog({
  payout,
  onClose,
}: {
  payout: Payout | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const { user } = useAuthUser();
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [amount, setAmount] = useState('');
  const [attested, setAttested] = useState(false);

  const { data: accounts } = useQuery({
    queryKey: ['admin', 'payout-accounts'],
    queryFn: () => api.admin.payoutAccounts(),
    enabled: !!payout,
  });
  const account = payout
    ? (accounts ?? []).find(
        (a) => a.organization?.id === payout.organizationId && a.currency === payout.currency,
      )
    : undefined;
  const soleOperator = payout ? verifiedByViewer(accounts ?? [], payout, user?.id) : false;
  const typedMinor = typedAmountToMinor(amount);
  const amountMatches = !!payout && typedMinor === payout.netMinor;
  const mayConfirm = amountMatches && (!soleOperator || (attested && reference.trim().length > 0));

  const reset = () => {
    setReference('');
    setNote('');
    setAmount('');
    setAttested(false);
  };
  const close = () => {
    reset();
    onClose();
  };

  const markPaid = useMutation({
    mutationFn: (payoutId: string) =>
      api.admin.markPayoutPaid(payoutId, {
        reference,
        note,
        amountConfirmedMinor: typedMinor ?? undefined,
        ...(soleOperator ? { soleOperatorAttestation: attested } : {}),
      }),
    onSuccess: (_r, payoutId) => {
      toast.push('Payout recorded as paid.', 'success');
      invalidatePayouts(qc, payoutId);
      close();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  return (
    <Dialog
      open={!!payout}
      onClose={close}
      title="Record a bank transfer as paid"
      footer={
        <>
          <Button variant="outline" onClick={close} disabled={markPaid.isPending}>
            Cancel
          </Button>
          <Button
            loading={markPaid.isPending}
            disabled={!mayConfirm}
            onClick={() => payout && markPaid.mutate(payout.id)}
          >
            Record as paid
          </Button>
        </>
      }
    >
      {payout && (
        <div className="space-y-4">
          <p
            className="rounded-md border border-status-warning/30 bg-tint-warning px-3 py-2 text-brand-ui text-text-primary"
            data-testid="record-not-send"
          >
            <strong>This does not send money.</strong> Send the bank transfer from the platform
            account first, then record it here with the bank&rsquo;s reference.
          </p>
          <dl className="grid grid-cols-1 gap-x-4 gap-y-2 rounded-md border border-border px-3 py-2 text-brand-ui sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt className="text-text-muted">Organizer</dt>
            <dd className="text-text-primary">
              {payout.organization?.name ?? payout.organizationId}
            </dd>
            <dt className="text-text-muted">Amount</dt>
            <dd className="font-semibold tabular-nums text-text-primary">
              {money(payout.netMinor, payout.currency)}
            </dd>
            <dt className="text-text-muted">Paid into</dt>
            <dd className="text-text-primary" data-testid="mark-paid-destination">
              {destinationWords(account) ?? 'No bank account on file'}
            </dd>
          </dl>
          {soleOperator ? (
            <p
              className="rounded-md border border-border bg-background-subtle px-3 py-2 text-brand-meta text-text-secondary"
              data-testid="sole-operator-note"
            >
              You verified this bank account. You can record this payout yourself only under
              sole-operator controls: the organizer has confirmed the account in their own console,
              48 hours have passed since you verified it, and you give the bank reference. This is
              recorded as Sole operator and emailed to the operations inbox.
            </p>
          ) : null}
          <Input
            label="Amount transferred"
            value={amount}
            inputMode="decimal"
            placeholder={(payout.netMinor / 100).toFixed(2)}
            hint={`Type the amount you sent, in ${payout.currency}. It must match this payout.`}
            error={
              amount.trim() && !amountMatches ? 'This does not match the payout amount.' : undefined
            }
            onChange={(e) => setAmount(e.target.value)}
          />
          <Input
            label={soleOperator ? 'Bank reference (required)' : 'Bank reference'}
            value={reference}
            maxLength={120}
            placeholder="UTR / wire reference"
            hint="What reconciles this payout to the bank statement. Recorded in the audit log."
            onChange={(e) => setReference(e.target.value)}
          />
          {soleOperator ? (
            <label className="flex items-start gap-2 text-brand-ui text-text-secondary">
              <input
                type="checkbox"
                className="mt-1"
                checked={attested}
                onChange={(e) => setAttested(e.target.checked)}
              />
              I am the only operator. I made this transfer and checked it on the bank statement.
            </label>
          ) : null}
          <Textarea
            label="Note (optional)"
            rows={2}
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
      )}
    </Dialog>
  );
}

export function FailPayoutDialog({
  payout,
  onClose,
}: {
  payout: Payout | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [failureReason, setFailureReason] = useState('');
  const close = () => {
    setFailureReason('');
    onClose();
  };
  /*
    A returned transfer had no representation at all: the ledger said the organizer had been
    paid while the money sat back in the platform's account. A failed payout returns its
    revenue to the unsettled pool, so the next settlement picks it up by itself.
  */
  const markFailed = useMutation({
    mutationFn: (payoutId: string) => api.admin.markPayoutFailed(payoutId, failureReason),
    onSuccess: (_r, payoutId) => {
      toast.push(
        'Payout recorded as failed. Its revenue returns to the next settlement.',
        'success',
      );
      invalidatePayouts(qc, payoutId);
      close();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });
  return (
    <Dialog
      open={!!payout}
      onClose={close}
      title="Record a failed payout?"
      footer={
        <>
          <Button variant="outline" onClick={close} disabled={markFailed.isPending}>
            Cancel
          </Button>
          <Button
            variant="danger"
            loading={markFailed.isPending}
            disabled={!failureReason.trim()}
            onClick={() => payout && markFailed.mutate(payout.id)}
          >
            Record failure
          </Button>
        </>
      }
    >
      {payout && (
        <div className="space-y-3">
          <p>
            {money(payout.netMinor, payout.currency)} to{' '}
            {payout.organization?.name ?? 'this organizer'} did not arrive. Its revenue goes back
            into the next settlement, so nothing is lost.
          </p>
          <Textarea
            label="What happened"
            rows={3}
            maxLength={500}
            value={failureReason}
            placeholder="Bank returned it: account closed"
            hint="Recorded on the payout and in the audit log."
            onChange={(e) => setFailureReason(e.target.value)}
          />
        </div>
      )}
    </Dialog>
  );
}
