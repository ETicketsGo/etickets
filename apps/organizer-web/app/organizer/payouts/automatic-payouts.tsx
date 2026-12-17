'use client';

/*
  ── AUTOMATIC PAYOUTS, PER EVENT ───────────────────────────────────────────────────────
  Shown only when the organizer has events paid automatically by Stripe or Razorpay. Each row
  says, in plain words, where that event's money is: held until the show and the holding period
  are over, being paid, paid (only once the provider confirmed it), or on hold. Read only.
*/
import { useQuery } from '@tanstack/react-query';
import {
  api,
  Badge,
  Card,
  money,
  recordedAt,
  type BadgeTone,
  type BankPayoutState,
  type OrganizerAutomaticPayout,
} from '@eticketsgo/web-kit';

/*
  The bank step, shown apart from the transfer. "Paid" above means the money reached the
  organizer's Stripe account; Stripe then pays it to their bank on its own schedule.
*/
function bankLine(b: BankPayoutState | null | undefined): { text: string; warn: boolean } | null {
  if (!b || b.state === 'NOT_TRANSFERRED') return null;
  if (b.state === 'IN_STRIPE_ACCOUNT') {
    return {
      text: 'Transferred to your Stripe account. Stripe pays it to your bank on its schedule.',
      warn: false,
    };
  }
  if (b.state === 'ON_THE_WAY') {
    return {
      text: b.expectedOn
        ? `On the way to your bank, expected ${b.expectedOn}.`
        : 'On the way to your bank.',
      warn: false,
    };
  }
  if (b.state === 'PAID_TO_BANK') {
    return {
      text: b.paidOn ? `Paid to your bank on ${b.paidOn}.` : 'Paid to your bank.',
      warn: false,
    };
  }
  return {
    text: `Stripe could not pay this to your bank${b.reason ? `: ${b.reason}` : ''}. Check your bank details in Stripe.`,
    warn: true,
  };
}

const STATE: Record<
  OrganizerAutomaticPayout['state'],
  { label: string; tone: BadgeTone; help: string }
> = {
  MANUAL: {
    label: 'Bank transfer',
    tone: 'neutral',
    help: 'Paid by bank transfer from this page.',
  },
  HELD: {
    label: 'Held',
    tone: 'info',
    help: 'Held until the event is over and the holding period has passed, then paid automatically.',
  },
  ON_HOLD_BY_ADMIN: {
    label: 'On hold',
    tone: 'warning',
    help: 'Our team has put this payout on hold. Contact support if you have questions.',
  },
  DISPUTED: {
    label: 'Disputed',
    tone: 'warning',
    help: 'A buyer disputed a payment for this event. It is paid automatically once the dispute is resolved.',
  },
  PAYING: {
    label: 'Being paid',
    tone: 'info',
    help: 'Sent to your payout account; waiting for the provider to confirm.',
  },
  PAID: {
    label: 'Paid',
    tone: 'success',
    help: 'The provider confirmed the money reached your payout account.',
  },
  RETRYING: {
    label: 'Retrying',
    tone: 'warning',
    help: 'The last try did not go through. We will try again automatically.',
  },
  NEEDS_ATTENTION: {
    label: 'Delayed',
    tone: 'warning',
    help: 'This payout is delayed. Our team has been told and is looking into it.',
  },
  CANCELLED_EVENT: {
    label: 'Event cancelled',
    tone: 'neutral',
    help: 'The event was cancelled, so buyers are refunded and nothing is paid out.',
  },
};

export function AutomaticPayouts({ orgId }: { orgId: string }) {
  const q = useQuery({
    queryKey: ['org-automatic-payouts', orgId],
    queryFn: () => api.organizerPayments.automaticPayouts(orgId),
  });
  const rows = q.data ?? [];
  if (rows.length === 0) return null;
  return (
    <div data-testid="automatic-payouts">
      <Card title="Automatic payouts">
        <p className="mb-3 max-w-prose text-brand-ui text-text-secondary">
          These events are paid to your payout account automatically after each show and its holding
          period. You do not need to request them.
        </p>
        <ul className="divide-y divide-border">
          {rows.map((r) => {
            const st = STATE[r.state];
            const carried = r.state === 'PAID' ? (r.carriedMinor ?? 0) : 0;
            const carriedPaid = r.state === 'PAID' ? (r.carriedPaidMinor ?? 0) : 0;
            return (
              <li
                key={r.settlementId}
                className="flex flex-wrap items-start justify-between gap-2 py-3"
              >
                <div className="min-w-0 space-y-1">
                  <p className="font-medium text-text-primary">{r.eventTitle}</p>
                  <p className="text-brand-meta text-text-secondary">{st.help}</p>
                  {r.paidAt ? (
                    <p className="text-brand-meta text-text-muted">
                      Confirmed {recordedAt(r.paidAt)}
                    </p>
                  ) : null}
                  {(() => {
                    const line = bankLine(r.bank);
                    return line ? (
                      <p
                        className={`text-brand-meta ${line.warn ? 'text-status-error' : 'text-text-secondary'}`}
                        data-testid="bank-step"
                      >
                        {line.text}
                      </p>
                    ) : null;
                  })()}
                  {carried > 0 ? (
                    <p className="text-brand-meta text-text-secondary">
                      Paid, {money(carried, r.currency)} below the provider minimum is carried. It
                      is too small for the provider to transfer on its own, so it is added to a
                      later payout once your carried amounts reach the minimum.
                    </p>
                  ) : null}
                  {carriedPaid > 0 ? (
                    <p className="text-brand-meta text-text-secondary">
                      {money(carriedPaid, r.currency)} that was carried has been paid with a later
                      payout.
                    </p>
                  ) : null}
                  {(r.takenBackMinor ?? 0) > 0 ? (
                    <p className="text-brand-meta text-text-secondary">
                      {money(r.takenBackMinor ?? 0, r.currency)} was taken back from your payout
                      account for refunds after it was paid.
                    </p>
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <Badge tone={carried > 0 ? 'warning' : st.tone}>
                    {carried > 0 ? 'Paid, part carried' : st.label}
                  </Badge>
                  <span className="text-brand-ui font-medium text-text-primary">
                    {money(r.state === 'PAID' ? r.paidMinor : r.owedMinor, r.currency)}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      </Card>
    </div>
  );
}
