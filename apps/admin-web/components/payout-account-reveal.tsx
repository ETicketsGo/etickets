'use client';

import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import {
  api,
  Button,
  Dialog,
  Input,
  useToast,
  errorMessage,
  type PayoutAccount,
} from '@eticketsgo/web-kit';

/**
 * Showing one payout account's full number: ask why, then show it once.
 *
 * The only way a full account number reaches the admin console. The API asks for a fresh
 * authenticator code (the step-up dialog opens on its own), refuses a reason that looks like an
 * account number, and writes who asked and why to the audit log. The number lives in this
 * component's state only while the second dialog is open; closing it forgets the number.
 *
 * Used by the Payouts page and by each organizer's own page, so the two can never differ.
 */
export function PayoutAccountReveal({
  account,
  organizationName,
  onClose,
}: {
  /** The account to reveal. Null keeps both dialogs closed. */
  account: PayoutAccount | null;
  /** Shown in the first dialog so the operator knows whose number they are about to see. */
  organizationName?: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [revealed, setRevealed] = useState<{ account: PayoutAccount; number: string } | null>(null);

  const reveal = useMutation({
    mutationFn: () => api.admin.revealPayoutAccount(account!.id, reason),
    onSuccess: (full) => {
      setRevealed({ account: full, number: full.accountNumber });
      setReason('');
      onClose();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const close = () => {
    setReason('');
    onClose();
  };

  return (
    <>
      <Dialog
        open={!!account}
        onClose={close}
        title="Show the account number?"
        footer={
          <>
            <Button variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button
              loading={reveal.isPending}
              disabled={!reason.trim()}
              onClick={() => reveal.mutate()}
            >
              Show it
            </Button>
          </>
        }
      >
        {account && (
          <div className="space-y-3">
            <p>
              {organizationName ?? account.organization?.name} &middot; {account.currency} &middot;
              ending {account.accountLast4}
            </p>
            <Input
              label="Why do you need it?"
              value={reason}
              maxLength={200}
              placeholder="Making the September settlement transfer"
              hint="Stored in the audit log with your name. You may be asked for an authenticator code."
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        )}
      </Dialog>

      <Dialog
        open={!!revealed}
        onClose={() => setRevealed(null)}
        title="Account number"
        footer={
          <Button variant="outline" onClick={() => setRevealed(null)}>
            Done
          </Button>
        }
      >
        {revealed && (
          <div className="space-y-2">
            <p className="text-brand-ui text-text-secondary">
              {revealed.account.holderName} &middot; {revealed.account.bankName} &middot;{' '}
              {revealed.account.bankCode}
            </p>
            <p
              className="select-all rounded-md border border-border bg-background-subtle px-3 py-2 font-mono text-brand-lead"
              data-testid="revealed-account-number"
            >
              {revealed.number}
            </p>
            <p className="text-brand-meta text-text-muted">
              This reveal is in the audit log. Close this when you have made the transfer.
            </p>
          </div>
        )}
      </Dialog>
    </>
  );
}
