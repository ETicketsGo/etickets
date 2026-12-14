'use client';

/*
  ── FINANCE OVERVIEW ─────────────────────────────────────────────────────────────────────
  The platform's money per currency, on one page, kept apart the way it really is:
  what buyers paid, what the platform keeps and what the provider charged, what organizers are
  owed and where that stands. Sums of stored columns only (FinanceOverviewService); currencies are
  never added together; buyer-paid fees are never shown as organizer deductions.

  It answers "how much do we owe organizers right now, and to whom" - the list of organizers
  with the most earned and not yet in a payout links to their settlements.
*/
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import {
  api,
  ButtonLink,
  Card,
  EmptyState,
  ErrorState,
  PageHeader,
  Skeleton,
  money,
  moneyFractionDigits,
  recordedAt,
  type FinanceOverview,
} from '@eticketsgo/web-kit';
import { MoneySection } from '@/components/finance-ui';
import { processingSplitLines } from '@/lib/processing-fees';

type Cur = FinanceOverview['currencies'][number];

export default function FinanceOverviewPage() {
  const q = useQuery({
    queryKey: ['admin', 'finance-overview'],
    queryFn: () => api.admin.financeOverview(),
  });
  return (
    <div className="space-y-6">
      <PageHeader
        title="Finance overview"
        description="Every online sale, per currency: what buyers paid, what the platform keeps, what organizers are owed and how much of it has been paid. Currencies are never added together."
        breadcrumbs={[{ label: 'Payouts', href: '/admin/payouts' }, { label: 'Finance overview' }]}
        meta={
          q.data ? (
            <span className="text-brand-meta text-text-muted">As of {recordedAt(q.data.asOf)}</span>
          ) : undefined
        }
      />
      {q.isLoading ? (
        <Skeleton className="h-64 w-full" />
      ) : q.isError || !q.data ? (
        <ErrorState
          message="We couldn't load the overview. Please try again."
          onRetry={() => q.refetch()}
        />
      ) : q.data.currencies.length === 0 ? (
        <EmptyState title="No online sales yet" />
      ) : (
        <>
          {q.data.currencies.map((c) => (
            <CurrencyBlock key={c.currency} c={c} />
          ))}
          <TopUnpaid rows={q.data.topUnpaid} />
        </>
      )}
    </div>
  );
}

function CurrencyBlock({ c }: { c: Cur }) {
  const digits = moneyFractionDigits(
    [
      c.ticketSalesMinor,
      c.buyerFeesMinor,
      c.organizerFeesMinor,
      c.taxMinor,
      c.collectedMinor,
      c.providerCostMinor,
      c.refundedToBuyersMinor,
      c.organizerEarningsMinor,
      c.paidMinor,
      c.inPayoutMinor,
      c.notYetInPayoutMinor,
    ],
    c.currency,
  );
  const m = (minor: number) => money(minor, c.currency, undefined, digits);
  const feesCharged = c.buyerFeesMinor + c.organizerFeesMinor;
  const processing = c.cancellationProcessingMinor ?? 0;
  const processingPending = c.cancellationProcessingPending ?? 0;
  const processingUndecided = c.cancellationProcessingUndecided ?? 0;
  const absorbed = c.cancellationProcessingAbsorbedMinor ?? 0;
  const absorbedUnknown = c.cancellationProcessingAbsorbedUnknown ?? 0;
  return (
    <section
      aria-label={`${c.currency} finances`}
      className="space-y-3"
      data-testid={`overview-${c.currency}`}
    >
      <h2 className="text-brand-title font-semibold text-text-primary">
        {c.currency}{' '}
        <span className="text-brand-meta font-normal text-text-muted">
          {c.bookings.toLocaleString()} online booking{c.bookings === 1 ? '' : 's'} ·{' '}
          {c.capturedPayments.toLocaleString()} captured payment
          {c.capturedPayments === 1 ? '' : 's'}
        </span>
      </h2>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <MoneySection
          title="What buyers paid"
          lines={[
            { label: 'Ticket sales', value: m(c.ticketSalesMinor) },
            ...(c.discountMinor ? [{ label: 'Discounts', value: `− ${m(c.discountMinor)}` }] : []),
            {
              label: 'Fees paid by buyers',
              value: m(c.buyerFeesMinor),
              note: 'On top of the ticket price. Not taken from organizers.',
            },
            ...(c.taxMinor ? [{ label: 'Tax added', value: m(c.taxMinor) }] : []),
            { label: 'Collected (captured payments)', value: m(c.collectedMinor), strong: true },
            {
              label: 'Refunded to buyers',
              value: c.refundedToBuyersMinor ? `− ${m(c.refundedToBuyersMinor)}` : m(0),
            },
          ]}
        />
        <MoneySection
          title="Fees and provider cost"
          lines={[
            { label: 'Fees paid by buyers', value: m(c.buyerFeesMinor) },
            { label: 'Fees paid by organizers', value: m(c.organizerFeesMinor) },
            /*
              The two fees together are "fees charged", not platform fees: payment processing is
              the provider's charge, passed through, and never platform income. Split when the
              API sends the two parts.
            */
            { label: 'Fees charged', value: m(feesCharged), strong: true },
            ...(c.bookingFeesMinor !== undefined && c.paymentFeesMinor !== undefined
              ? [
                  { label: 'Booking fees (ETicketsGo)', value: m(c.bookingFeesMinor) },
                  {
                    label: 'Processing fees collected',
                    value: m(c.paymentFeesMinor),
                    note: 'The processing fee charged on each booking (set per market). What Razorpay or Stripe kept is the provider cost below.',
                  },
                ]
              : []),
            {
              label: 'Payment provider cost',
              value: m(c.providerCostMinor),
              note: c.providerCostUnknown
                ? `${c.providerCostUnknown} payment${c.providerCostUnknown === 1 ? '' : 's'} without a recorded provider cost, so this is a floor. UPI is charged nothing.`
                : 'As recorded on each payment.',
            },
            {
              /*
                Its own line (owner rules 2026-12-13): the provider's fee on refunds of shows an
                admin cancelled because of ETicketsGo, or put on ETicketsGo. The platform's cost,
                never charged to an organizer and inside no organizer figure.
              */
              label: 'Cancellation processing cost absorbed by ETicketsGo',
              value: absorbed ? `− ${m(absorbed)}` : m(0),
              note: absorbedUnknown
                ? `Plus ${absorbedUnknown} waived before the provider stated its fee.`
                : 'Never charged to an organizer.',
            },
          ]}
        />
        {c.processingSplit && (
          <MoneySection
            title="Processing: collected vs provider cost"
            description="Booking fees are not in these figures."
            testId={`processing-split-${c.currency}`}
            lines={processingSplitLines(c.processingSplit, m)}
          />
        )}
        <MoneySection
          title="What organizers are owed"
          lines={[
            {
              label: 'Ticket sales less discounts',
              value: m(c.ticketSalesMinor - c.discountMinor),
            },
            {
              label: 'Fees paid by organizers',
              value: c.organizerFeesMinor ? `− ${m(c.organizerFeesMinor)}` : m(0),
            },
            {
              label: 'Refunds (organizer share)',
              value:
                c.organizerRefundShareMinor - processing
                  ? `− ${m(c.organizerRefundShareMinor - processing)}`
                  : m(0),
            },
            {
              /*
                Named on its own: the provider's actual fee on payments whose show the organizer
                cancelled. The buyer got everything back and the provider kept its fee, so the
                organizer who cancelled bears it (owner policy 2026-12-12).
              */
              label: 'Payment processing on cancelled bookings',
              value: processing ? `− ${m(processing)}` : m(0),
              note: processingPending
                ? `${processingPending} cancelled booking${processingPending === 1 ? '' : 's'} held out of payouts${processingUndecided ? `, ${processingUndecided} waiting for someone to decide who pays` : ''}. See Cancellation costs.`
                : 'The payment provider keeps its fee on a refund. The organizer pays it when they cancelled, or an admin cancelled because of them.',
            },
            { label: 'Organizer earnings', value: m(c.organizerEarningsMinor), strong: true },
            { label: 'Paid', value: m(c.paidMinor) },
            { label: 'In a payout, not yet paid', value: m(c.inPayoutMinor) },
            {
              label: 'Not yet in a payout',
              value: m(c.notYetInPayoutMinor),
              note: 'Held for the event or its holding period, or ready to settle.',
              strong: true,
            },
          ]}
        />
      </div>
      {c.failedPayouts || c.openDisputes ? (
        <p className="text-brand-ui text-status-warning">
          {c.failedPayouts
            ? c.failedPayouts === 1
              ? '1 failed payout: its money is owed again. '
              : `${c.failedPayouts} failed payouts: their money is owed again. `
            : ''}
          {c.openDisputes
            ? `${c.openDisputes} open dispute${c.openDisputes === 1 ? '' : 's'}: those bookings are held until decided.`
            : ''}
        </p>
      ) : null}
    </section>
  );
}

function TopUnpaid({ rows }: { rows: FinanceOverview['topUnpaid'] }) {
  // One decimal shape per currency across the list, so "₹32,979" never sits above "₹19,874.18".
  const digitsFor = new Map(
    [...new Set(rows.map((r) => r.currency))].map((cur) => [
      cur,
      moneyFractionDigits(
        rows.filter((r) => r.currency === cur).flatMap((r) => [r.notYetInPayoutMinor, r.paidMinor]),
        cur,
      ),
    ]),
  );
  const m = (minor: number, cur: string) => money(minor, cur, undefined, digitsFor.get(cur));
  return (
    <Card
      title="Owed and not yet in a payout"
      action={
        <ButtonLink href="/admin/settlements" variant="outline" size="sm">
          Settlements
        </ButtonLink>
      }
    >
      {rows.length === 0 ? (
        <p className="text-brand-ui text-text-muted">
          Every organizer&rsquo;s earnings are paid or in a payout.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {rows.map((r) => (
            <li
              key={`${r.organizationId}-${r.currency}`}
              className="flex flex-wrap items-baseline justify-between gap-2 py-2.5 text-brand-ui"
            >
              <Link
                href={`/admin/settlements?organizationId=${r.organizationId}`}
                className="min-w-0 font-medium text-action-primary hover:underline"
              >
                {r.name}
              </Link>
              <span className="text-text-secondary">
                <span className="font-semibold tabular-nums text-text-primary">
                  {m(r.notYetInPayoutMinor, r.currency)}
                </span>{' '}
                not in a payout · {m(r.paidMinor, r.currency)} paid
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
