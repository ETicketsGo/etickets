'use client';

import { useQuery } from '@tanstack/react-query';
import {
  api,
  Card,
  StatusPill,
  money,
  type MoneyPositionCurrency,
  type PillTone,
  type PlatformPayoutRow,
} from '@eticketsgo/web-kit';
import { StripeWebhookHolds } from './stripe-webhook-holds';

const PAYOUT_LABEL: Record<PlatformPayoutRow['status'], [string, PillTone]> = {
  REQUESTED: ['Requested', 'neutral'],
  PENDING: ['Pending', 'warning'],
  IN_TRANSIT: ['On the way', 'warning'],
  PAID: ['Paid to bank', 'success'],
  FAILED: ['Failed', 'error'],
  CANCELED: ['Cancelled', 'error'],
  UNKNOWN: ['Being checked', 'warning'],
};

function Line({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1">
      <dt className={strong ? 'font-semibold text-text-primary' : 'text-text-secondary'}>
        {label}
      </dt>
      <dd
        className={`tabular-nums whitespace-nowrap ${strong ? 'font-semibold text-text-primary' : 'text-text-primary'}`}
      >
        {value}
      </dd>
    </div>
  );
}

/**
 * Where the money collected through Stripe stands, per currency: the provider's fees, ETicketsGo's
 * own revenue, what organizers are owed (held, due, unpaid manual, in their Stripe account), and the
 * company funds the earnings sweep may pay to the company bank. Read only.
 *
 * Revenue and provider fees come from the finance overview (the same read model the Finance page
 * uses); liabilities and company funds from the money position, which is exactly what the sweep
 * pays from, so the page and the sweep cannot disagree.
 */
export function MoneyPositionSection() {
  const position = useQuery({
    queryKey: ['admin', 'money-position'],
    queryFn: () => api.admin.finance.position(),
  });
  const overview = useQuery({
    queryKey: ['admin', 'finance-overview'],
    queryFn: () => api.admin.financeOverview(),
  });
  const data = position.data;
  if (position.isLoading || !data) return null;
  const shown = data.positions.filter(
    (p) =>
      (p.availableMinor ?? 0) !== 0 ||
      p.totalMinor !== 0 ||
      p.inConnectedAccountsMinor !== 0 ||
      p.paidToBankMinor !== 0,
  );
  const holds = data.blockingWebhooks ?? [];
  if (!shown.length && !data.recentPayouts.length && !holds.length) return null;

  const revenueOf = (currency: string) =>
    overview.data?.currencies.find((c) => c.currency.toLowerCase() === currency);

  return (
    <section aria-labelledby="money-position-heading" className="space-y-3">
      <h2
        id="money-position-heading"
        className="font-brand-display text-brand-title text-text-primary"
      >
        Money position (Stripe)
      </h2>
      <p className="text-brand-meta text-text-secondary">
        Earnings sweep {data.sweepEnabled ? 'on' : 'off'}: once a day it pays only the company funds
        below to the company bank. Reserve {(data.terms.reserveBps / 100).toFixed(2)}% of the last
        90 days of sales
        {data.terms.reserveFixedMinor > 0
          ? ` plus a fixed ${data.terms.reserveFixedMinor} (minor units)`
          : ''}
        .{data.balanceRead ? '' : ' Stripe balance could not be read just now.'}
      </p>
      <StripeWebhookHolds rows={holds} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {shown.map((p) => (
          <PositionCard key={p.currency} p={p} revenue={revenueOf(p.currency)} />
        ))}
      </div>
      {data.recentPayouts.length > 0 && (
        <Card title="ETicketsGo earnings payouts">
          <ul className="divide-y divide-border text-brand-body">
            {data.recentPayouts.map((r) => {
              const [label, tone] = PAYOUT_LABEL[r.status];
              return (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span className="text-text-secondary">{r.sweepDate}</span>
                  <span className="tabular-nums text-text-primary">
                    {money(r.amountMinor, r.currency.toUpperCase())}
                  </span>
                  <StatusPill tone={tone}>{label}</StatusPill>
                  <span className="w-full text-brand-meta text-text-muted">
                    Kept for organizers {money(r.organizerLiabilityMinor, r.currency.toUpperCase())}
                    , refunds {money(r.refundLiabilityMinor, r.currency.toUpperCase())}, reserve{' '}
                    {money(r.reserveMinor, r.currency.toUpperCase())}
                    {r.providerPayoutId ? ` · ${r.providerPayoutId}` : ''}
                    {r.failureMessage ? ` · ${r.failureMessage}` : ''}
                  </span>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </section>
  );
}

function PositionCard({
  p,
  revenue,
}: {
  p: MoneyPositionCurrency;
  revenue?: {
    bookingFeesMinor?: number;
    paymentFeesMinor?: number;
    taxMinor: number;
    providerCostMinor: number;
    providerCostUnknown: number;
  };
}) {
  const cur = p.currency.toUpperCase();
  const m = (v: number | null) => (v === null ? 'Not read' : money(v, cur));
  return (
    <Card title={cur}>
      <dl className="text-brand-body">
        {revenue && (
          <>
            <Line
              label="ETicketsGo booking fees (revenue)"
              value={m(revenue.bookingFeesMinor ?? 0)}
            />
            <Line
              label="Processing fees charged (revenue)"
              value={m(revenue.paymentFeesMinor ?? 0)}
            />
            <Line
              label="Tax collected from buyers (owed as tax, not revenue)"
              value={m(revenue.taxMinor)}
            />
            <Line
              label={`Provider processing fees${revenue.providerCostUnknown ? ` (${revenue.providerCostUnknown} not yet known)` : ''}`}
              value={m(revenue.providerCostMinor)}
            />
          </>
        )}
        <Line label="Stripe available balance" value={m(p.availableMinor)} strong />
        <Line label="Stripe pending (not counted)" value={m(p.pendingMinor)} />
        <Line
          label="Organizers: held until the event and hold end"
          value={m(p.automaticHeldMinor)}
        />
        <Line label="Organizers: due, not yet transferred" value={m(p.automaticDueMinor)} />
        <Line label="Organizers: manual payouts not yet paid" value={m(p.manualUnpaidMinor)} />
        {p.unlinkedPaymentsMinor > 0 && (
          <Line
            label="Organizers: payments not yet in a settlement"
            value={m(p.unlinkedPaymentsMinor)}
          />
        )}
        {p.inFlightPaymentsMinor > 0 && (
          <Line
            label="Payments started, not yet confirmed (held in full)"
            value={m(p.inFlightPaymentsMinor)}
          />
        )}
        <Line label="Buyer refunds not yet sent" value={m(p.refundLiabilityMinor)} />
        <Line label="Refund and dispute reserve" value={m(p.reserveMinor)} />
        <Line label="Company funds available" value={m(p.companyAvailableMinor)} strong />
        <Line
          label="In organizers' Stripe accounts (transferred)"
          value={m(p.inConnectedAccountsMinor)}
        />
        <Line label="Paid on to organizers' banks" value={m(p.paidToBankMinor)} />
      </dl>
    </Card>
  );
}
