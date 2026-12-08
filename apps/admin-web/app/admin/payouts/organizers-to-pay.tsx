'use client';

/*
  ── ORGANIZERS TO PAY ───────────────────────────────────────────────────────────────────
  The top of Admin → Payouts: every organizer owed money, whether or not anybody has prepared a
  settlement yet, with the next step and what stands in its way. Each row opens the organizer's
  payout page, where staff prepare, transfer and record.
*/
import { useQuery } from '@tanstack/react-query';
import {
  api,
  Badge,
  ButtonLink,
  Card,
  ErrorState,
  Skeleton,
  deskFigures,
  money,
  moneyFractionDigits,
  type PayoutDeskRow,
} from '@eticketsgo/web-kit';

const NEXT: Record<
  PayoutDeskRow['nextStep'],
  { label: string; tone: 'success' | 'info' | 'warning' | 'neutral'; button: string }
> = {
  PREPARE: { label: 'Ready to prepare', tone: 'success', button: 'Pay organizer' },
  RECORD_TRANSFER: { label: 'Prepared: transfer and record', tone: 'info', button: 'Continue' },
  WAIT_FOR_FUNDS: {
    label: 'Waiting for provider funds',
    tone: 'neutral',
    button: 'Open',
  },
  WAIT: { label: 'Held: holding period', tone: 'neutral', button: 'Open' },
  RESOLVE: { label: 'Blocked', tone: 'warning', button: 'See why' },
  NONE: { label: 'Nothing to pay', tone: 'neutral', button: 'Open' },
};

export function OrganizersToPay() {
  const q = useQuery({ queryKey: ['admin', 'payout-desk'], queryFn: () => api.admin.payoutDesk() });
  return (
    <Card
      title="Organizers to pay"
      action={
        q.data ? (
          <Badge tone="neutral">{q.data.rows.length.toLocaleString()} owed money</Badge>
        ) : undefined
      }
    >
      {q.isLoading ? (
        <Skeleton className="h-32 w-full" />
      ) : q.isError || !q.data ? (
        <ErrorState message="We couldn't load who is owed money." onRetry={() => q.refetch()} />
      ) : q.data.rows.length === 0 ? (
        <p className="text-brand-ui text-text-muted">No organizer is owed money right now.</p>
      ) : (
        <ul className="divide-y divide-border" data-testid="organizers-to-pay">
          {q.data.rows.map((r) => (
            <DeskLine key={`${r.organizationId}-${r.currency}`} r={r} />
          ))}
        </ul>
      )}
    </Card>
  );
}

function DeskLine({ r }: { r: PayoutDeskRow }) {
  const digits = moneyFractionDigits(
    [
      r.netEarningsMinor,
      r.availableMinor,
      r.heldMinor,
      r.inPayoutMinor,
      r.paidMinor,
      r.outstandingMinor,
    ],
    r.currency,
  );
  const m = (minor: number) => money(minor, r.currency, undefined, digits);
  const next = NEXT[r.nextStep];
  const fig = deskFigures(r);
  const why = r.blockers.find((b) => b.code !== 'OPEN_DISPUTE') ?? r.blockers[0];
  return (
    <li className="flex flex-col gap-3 py-3 lg:flex-row lg:items-center lg:justify-between">
      <div className="min-w-0 space-y-1">
        <p className="font-medium text-text-primary">
          {r.name} <span className="text-brand-meta text-text-muted">· {r.currency}</span>
        </p>
        <p className="text-brand-ui text-text-secondary">
          Outstanding{' '}
          <strong className="tabular-nums text-text-primary">{m(r.outstandingMinor)}</strong> · past
          holding period {m(r.availableMinor)} · ready{' '}
          <span data-testid="desk-ready">{m(fig.ready)}</span> · held {m(r.heldMinor)}
          {r.inPayoutMinor ? ` · prepared ${m(r.inPayoutMinor)}` : ''} · paid {m(r.paidMinor)}
          {fig.paidExternally ? ` (outside the console ${m(fig.paidExternally)})` : ''}
        </p>
        {fig.waitingForProvider ? (
          <p className="text-brand-meta text-text-secondary" data-testid="desk-provider-wait">
            Provider funds: {fig.settledCount} of {fig.paymentCount} payments settled
            {fig.expectedBy
              ? fig.overdue
                ? `, rest expected by about ${fig.expectedBy} (overdue: check with the provider)`
                : `, rest expected by about ${fig.expectedBy}`
              : ''}
            .
          </p>
        ) : null}
        {why && r.nextStep !== 'PREPARE' ? (
          <p className="text-brand-meta text-text-muted">{why.message}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        <Badge tone={next.tone}>{next.label}</Badge>
        <ButtonLink
          href={`/admin/payouts/organizations/${r.organizationId}`}
          size="sm"
          variant={
            r.nextStep === 'PREPARE' || r.nextStep === 'RECORD_TRANSFER' ? 'primary' : 'outline'
          }
        >
          {next.button}
        </ButtonLink>
      </div>
    </li>
  );
}
