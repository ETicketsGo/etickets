'use client';

/*
  ── PAYING AN ORGANIZER, IN THREE STEPS ─────────────────────────────────────────────────
  Paying an organizer is three different acts and the screen keeps them apart:
  1. Prepare the payout - the platform works out what is owed and fixes it (no money moves).
  2. Transfer the money - a person sends it from the platform's bank (NEFT/IMPS, ACH/wire).
     ETicketsGo never sends it; this screen only shows where to send it, once, audited.
  3. Record the transfer - the bank's reference (UTR), the amount typed again, an authenticator
     code. Only now is the payout PAID, and only once.
*/
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { CheckCircle2, Circle, CircleDot } from 'lucide-react';
import {
  api,
  Button,
  Dialog,
  Textarea,
  errorMessage,
  useToast,
  type RevealedPayoutAccount,
} from '@eticketsgo/web-kit';

export type StepState = 'done' | 'current' | 'todo' | 'blocked';

export function Step({
  n,
  title,
  state,
  children,
}: {
  n: number;
  title: string;
  state: StepState;
  children?: React.ReactNode;
}) {
  const Icon = state === 'done' ? CheckCircle2 : state === 'current' ? CircleDot : Circle;
  const tone =
    state === 'done'
      ? 'text-status-success'
      : state === 'current'
        ? 'text-action-primary'
        : state === 'blocked'
          ? 'text-status-warning'
          : 'text-text-muted';
  return (
    <li className="flex gap-3" data-testid={`pay-step-${n}`} data-state={state}>
      <Icon className={`mt-0.5 h-5 w-5 shrink-0 ${tone}`} aria-hidden />
      <div className="min-w-0 flex-1 space-y-1.5">
        <p className="font-semibold text-text-primary">
          <span className="sr-only">
            Step {n}, {state === 'done' ? 'done' : state === 'blocked' ? 'blocked' : state}:{' '}
          </span>
          {n}. {title}
        </p>
        {children ? (
          <div className="space-y-2 text-brand-ui text-text-secondary">{children}</div>
        ) : null}
      </div>
    </li>
  );
}

export function Steps({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <ol aria-label={label} className="space-y-5">
      {children}
    </ol>
  );
}

/** Blockers, each with what to do about it. */
export function Blockers({
  items,
  onAction,
}: {
  items: Array<{ code: string; message: string; action?: { label: string; href: string } }>;
  /** Handle an action on this page instead of following its link. Return true when handled. */
  onAction?: (code: string) => boolean;
}) {
  if (items.length === 0) return null;
  return (
    <ul
      className="space-y-2 rounded-md border border-status-warning/40 bg-status-warning/10 p-3 text-brand-ui"
      data-testid="pay-blockers"
    >
      {items.map((b) => (
        <li key={b.code} className="text-text-primary">
          {b.message}{' '}
          {b.action ? (
            <a
              href={b.action.href}
              className="font-medium text-action-primary hover:underline"
              onClick={(e) => {
                if (onAction?.(b.code)) e.preventDefault();
              }}
            >
              {b.action.label}
            </a>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * The full bank details for the person about to make the transfer: asked for with a reason, and
 * recorded (the same audited reveal as Bank accounts). Shown in this dialog only.
 */
export function RevealBankDetails({
  accountId,
  amount,
  disabled,
}: {
  accountId: string;
  amount: string;
  disabled?: boolean;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState<RevealedPayoutAccount | null>(null);
  const reveal = useMutation({
    mutationFn: () => api.admin.revealPayoutAccount(accountId, reason.trim()),
    onSuccess: (a) => setShown(a),
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });
  const close = () => {
    setOpen(false);
    setShown(null);
    setReason('');
  };
  return (
    <>
      <Button variant="outline" size="sm" disabled={disabled} onClick={() => setOpen(true)}>
        View verified bank details
      </Button>
      <Dialog
        open={open}
        onClose={close}
        title={shown ? 'Send the transfer to' : 'Show the full bank details?'}
        footer={
          shown ? (
            <Button onClick={close}>Done</Button>
          ) : (
            <>
              <Button variant="secondary" onClick={close} disabled={reveal.isPending}>
                Cancel
              </Button>
              <Button
                loading={reveal.isPending}
                disabled={!reason.trim()}
                onClick={() => reveal.mutate()}
              >
                Show details
              </Button>
            </>
          )
        }
      >
        {shown ? (
          <dl
            className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-2 text-brand-ui"
            data-testid="revealed"
          >
            <dt className="text-text-muted">Amount</dt>
            <dd className="font-semibold tabular-nums text-text-primary">{amount}</dd>
            <dt className="text-text-muted">Account holder</dt>
            <dd className="text-text-primary">{shown.holderName}</dd>
            <dt className="text-text-muted">Bank</dt>
            <dd className="text-text-primary">{shown.bankName}</dd>
            <dt className="text-text-muted">Bank code</dt>
            <dd className="font-mono text-text-primary">{shown.bankCode}</dd>
            <dt className="text-text-muted">Account number</dt>
            <dd className="font-mono text-text-primary">{shown.accountNumber}</dd>
            <dd className="col-span-2 pt-2 text-brand-meta text-text-muted">
              Send it from the platform&rsquo;s bank. ETicketsGo does not send this money. Then come
              back and record the transfer with the bank&rsquo;s reference.
            </dd>
          </dl>
        ) : (
          <div className="space-y-3">
            <p className="text-brand-ui text-text-secondary">
              The full account number is shown once, here, and the view is recorded with your
              reason.
            </p>
            <Textarea
              label="Reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              required
              placeholder="e.g. Sending the payout by NEFT"
            />
          </div>
        )}
      </Dialog>
    </>
  );
}
