'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Banknote, CalendarClock, Clock, Info, Wallet, type LucideIcon } from 'lucide-react';
import {
  api,
  DataTable,
  ErrorState,
  MARKETS,
  PageHeader,
  SectionCard,
  Skeleton,
  SkeletonCard,
  StatCard,
  money as formatMoney,
  moneyFractionDigits,
  dateOnly,
  type Column,
  type OrganizerAnalytics,
  type PayoutSummary,
  summaryFigures,
  type PayoutSummaryCurrency,
  type TileTone,
} from '@eticketsgo/web-kit';
import { useOrg } from '@/components/org-context';
import { overviewBridge } from '@/lib/finance-view';
import { amountOwed, OWED_NOTE } from '@/lib/amount-owed';
import { ProviderSettled } from './provider-settled';
import { FinanceNotices } from './finance-notices';

/**
 * Where this organizer's money is, in one place.
 *
 * ── WHY THIS PAGE EXISTS ───────────────────────────────────────────────────────────
 * Money was in four places - Payouts, Receipts, Refunds and a revenue panel on the dashboard -
 * and none of them answered the question an organizer actually asks at month end: what came in,
 * what came off it, what is owed to me, and what has been paid. Each screen answered a fragment,
 * and none of them added up to the others.
 *
 * ── WHERE THE NUMBERS COME FROM ────────────────────────────────────────────────────
 * One endpoint, `GET /payouts/summary`, which runs the payout ledger's OWN eligibility rules and
 * the one settlement calculation. Nothing on this page is computed in the browser, so a finance
 * screen and the payout the ledger would actually raise cannot disagree - which is the failure
 * this whole programme has been avoiding.
 *
 * ── NOT THE OVERVIEW'S SALES ───────────────────────────────────────────────────────
 * The Overview shows what was SOLD. This page follows that money through the payout ledger -
 * held, payable, in a payout, paid - so no figure here is labelled "Gross sales": the same words
 * over a different quantity read as a contradiction. Neither endpoint returns a total sold, and
 * none is computed here; the page points to the Overview for it instead.
 *
 * ── WHAT IT DELIBERATELY DOES NOT SHOW ─────────────────────────────────────────────
 *   Tax. `Receipt.taxMinor` is buyer-side and its relationship to organizer proceeds is not
 *   modelled. In an inclusive-tax market like India it is not deducted from what the organizer
 *   is owed, so putting it in this ladder would state something false.
 *
 *   A promised next-payout date. The hold period and `payableFrom` say when revenue becomes
 *   ELIGIBLE; they do not say when a payout run happens. A date somebody plans around has to be
 *   a date, not an inference.
 *
 *   Provider-transfer money IN THE LADDER. Events settled through a connected provider are
 *   excluded from every figure the ladder shows, correctly - counting them would pay the same
 *   revenue twice. That money is no longer missing from the page: `ProviderSettled` below reads
 *   `GET /payouts/finance`, the certified read model over both settlement routes, and shows the
 *   provider route on its own. The two are never added together here, which is the double count
 *   that contract exists to prevent.
 */
const LADDER: { key: keyof PayoutSummaryCurrency; label: string; negative?: boolean }[] = [
  { key: 'gross', label: 'Gross from shows ready to pay out' },
  { key: 'discount', label: 'Less discounts', negative: true },
  { key: 'organizerFee', label: 'Less your platform fee', negative: true },
  { key: 'refund', label: 'Less refunds on these shows', negative: true },
];

/*
  Booking and payment fees are shown and NOT deducted, which is correct rather than an oversight:
  the gross is the ticket value net to the organizer and those two are borne by the customer on
  top of it. They sit in their own group, under a heading that says so, so nobody reads the
  column and assumes the arithmetic is wrong.
*/
const BUYER_FEES: { key: keyof PayoutSummaryCurrency; label: string }[] = [
  { key: 'bookingFee', label: 'Booking fees' },
  { key: 'paymentFee', label: 'Payment fees' },
];

/** "India - INR", from the market list, so a block names its market and not only its unit. */
/** Outside a currency block, an amount decides its own decimals. */
const money = (minor: number, currency: string) => formatMoney(minor, currency);

/*
  Inside a currency block, one decimal shape for every amount in it: "₹600" beside "₹18,274.18",
  and "₹25,672" above "- ₹55.82", read as different kinds of number.
*/
function blockDigits(row: PayoutSummaryCurrency): number {
  const values = Object.values(row).filter((v): v is number => typeof v === 'number');
  return moneyFractionDigits(values, row.currency);
}

/** Every figure is zero: the currency has nothing to show but a row of ₹0 tiles. */
function emptyCurrency(row: PayoutSummaryCurrency): boolean {
  return Object.values(row).every((v) => typeof v !== 'number' || v === 0);
}

function currencyTitle(currency: string): string {
  const names = MARKETS.filter((m) => m.currency === currency).map((m) => m.name);
  return names.length ? `${names.join(' / ')} - ${currency}` : currency;
}

/** An amount that comes off, written "- ₹55.82". Zero is never given a sign. */
function Amount({
  value,
  currency,
  negative,
  digits,
}: {
  value: number;
  currency: string;
  negative?: boolean;
  digits?: number;
}) {
  return (
    <>
      {negative && value !== 0 ? '- ' : ''}
      {formatMoney(Math.abs(value), currency, undefined, digits)}
    </>
  );
}

/*
  ── FOUR STAGES, NOT FOUR PARTS OF ONE TOTAL ─────────────────────────────────────
  Review caught the defect this layout replaces: the page led with "Gross sales ₹0" beside an
  Overview reading "Gross sales ₹19,787" and, lower down, "Held ₹20,187". Every number was right.
  `gross` here is not the organizer's sales: it is the gross of shows that have finished, passed
  the holding period and are NOT yet in a payout - the one input of the next payout. With the
  dashboard's label it read as a contradiction.

  So each currency now leads with where its money stands, in the order it moves (see the
  `PayoutSummaryCurrency` field docs in the payouts service):
    held     - ticket sales of shows not yet payable (after completed refunds, before fees - as `heldRevenue` computes it)
    net      - payable now and not in a payout yet (after fees and refunds)
    pending  - in a payout that has not been sent (that payout's net)
    paid     - in a payout that has been sent (that payout's net)
  They are four separate buckets of the ledger, shown side by side and never added up here: held
  is a gross and the other three are nets, so a sum would mix the two.
*/
function CurrencyBlock({
  row,
  analytics,
  providerSettledEvents,
  cancellationCost,
}: {
  row: PayoutSummaryCurrency;
  analytics: OrganizerAnalytics | undefined;
  providerSettledEvents: number;
  /** Payment processing this organizer bears on cancelled bookings, in this currency. */
  cancellationCost?: { chargedMinor: number; pending: number };
}) {
  const bridge = overviewBridge(analytics, row);
  const digits = blockDigits(row);
  // Past the holding period is not the same as ready: the payment provider must have paid too.
  const fig = summaryFigures(row);
  const owed = amountOwed(row.net);
  const readyLabel = owed.owes
    ? 'You owe'
    : fig.waitingForProvider
      ? 'Waiting for the payment provider'
      : 'Ready to pay out now';
  // Shadows the module's `money`: every amount in this block shares one decimal shape.
  const money = (minor: number, currency: string) =>
    formatMoney(minor, currency, undefined, digits);
  const stages: {
    label: string;
    value: number;
    hint: string;
    icon: LucideIcon;
    tile: TileTone;
  }[] = [
    {
      label: 'Held until shows finish',
      value: row.held,
      hint: 'Ticket sales after refunds, before fees. Not payable yet.',
      icon: CalendarClock,
      tile: 'amber',
    },
    {
      label: readyLabel,
      value: owed.amountMinor,
      hint: owed.owes
        ? OWED_NOTE
        : fig.waitingForProvider
          ? `Past the holding period, but only ${fig.settledCount} of ${fig.paymentCount} payments have reached ETicketsGo from the payment provider${fig.expectedBy ? ` (rest by about ${fig.expectedBy})` : ''}. Payable once all have.`
          : 'Payable, not in a payout yet. After fees and refunds.',
      icon: Wallet,
      tile: 'teal',
    },
    {
      label: 'In a payout, not sent',
      value: row.pending,
      hint: 'Raised and on its way to you.',
      icon: Clock,
      tile: 'blue',
    },
    {
      label: 'Paid to you',
      value: row.paid,
      hint: 'Payouts already sent.',
      icon: Banknote,
      tile: 'purple',
    },
  ];

  return (
    <section aria-labelledby={`finance-${row.currency}`} className="space-y-4">
      <h2
        id={`finance-${row.currency}`}
        className="flex items-center gap-2 text-brand-eyebrow uppercase text-text-muted"
      >
        <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-action-primary" />
        {currencyTitle(row.currency)}
      </h2>

      <ol
        className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
        aria-label="Where this money is"
      >
        {stages.map((s) => (
          <li key={s.label} className="min-w-0">
            <StatCard
              label={s.label}
              value={money(s.value, row.currency)}
              icon={s.icon}
              tile={s.tile}
              hint={s.hint}
            />
          </li>
        ))}
      </ol>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <SectionCard
          title="How 'Ready to pay out now' is worked out"
          description="Only shows that have finished and passed the holding period, and are not in a payout yet."
          headingLevel={3}
        >
          <dl className="divide-y divide-border rounded-md border border-border text-brand-ui">
            {LADDER.map(({ key, label, negative }) => (
              <div key={key} className="flex items-baseline justify-between gap-4 px-4 py-2.5">
                <dt className="text-text-secondary">{label}</dt>
                <dd className="tabular-nums text-text-primary">
                  <Amount
                    digits={digits}
                    value={row[key] as number}
                    currency={row.currency}
                    negative={negative}
                  />
                </dd>
              </div>
            ))}
            <div className="flex items-baseline justify-between gap-4 rounded-b-md bg-background-subtle px-4 py-3">
              <dt className="font-semibold text-text-primary">{readyLabel}</dt>
              <dd className="font-brand-text text-brand-title tabular-nums text-text-primary">
                {money(owed.amountMinor, row.currency)}
              </dd>
            </div>
          </dl>

          {/*
            A zero here means everything is ALREADY in a payout or still held, not that there is
            no money - browser QA once showed "Your net 0" above "Pending 1,598" and "Held 4,596".
            This line says where the rest went.
          */}
          {/*
            Named on its own (owner rules 2026-12-12/13): when YOU cancel a show, or ETicketsGo
            cancels it because of you, buyers get everything back and the payment provider keeps
            its processing fee, which you pay. It is inside "Less refunds" above and in your
            payouts; this line says how much of it there is.
          */}
          {cancellationCost &&
          (cancellationCost.chargedMinor > 0 || cancellationCost.pending > 0) ? (
            <div
              data-testid="cancellation-processing"
              className="mt-3 rounded-md border border-border bg-background-subtle px-4 py-3 text-brand-ui"
            >
              <div className="flex items-baseline justify-between gap-4">
                <span className="text-text-secondary">
                  Payment processing on cancelled bookings
                </span>
                <span className="tabular-nums text-text-primary">
                  <Amount
                    digits={digits}
                    value={cancellationCost.chargedMinor}
                    currency={row.currency}
                    negative
                  />
                </span>
              </div>
              <p className="mt-1 text-brand-meta text-text-muted">
                The fee the payment provider keeps on each refund when you cancel a paid show, or
                when ETicketsGo cancels it because of you. Buyers get everything back. It is
                included in refunds and comes off your payouts, or you owe it if there is not
                enough. When ETicketsGo cancels because of its own mistake, ETicketsGo pays it.
                {cancellationCost.pending > 0
                  ? ` ${cancellationCost.pending} cancelled ${cancellationCost.pending === 1 ? 'booking is' : 'bookings are'} held from payouts until the provider's exact fee is known or ETicketsGo decides who pays it.`
                  : ''}
              </p>
            </div>
          ) : null}
          <p className="mt-3 text-brand-meta text-text-muted">
            Money from shows that have not finished is under &quot;Held until shows finish&quot;.
            Money already in a payout is under &quot;In a payout, not sent&quot; or &quot;Paid to
            you&quot;.
          </p>
        </SectionCard>

        <SectionCard
          title="Paid by the buyer, not taken from you"
          description="Charged on top of the ticket price for the same shows. Not deducted above."
          headingLevel={3}
        >
          <dl className="divide-y divide-border rounded-md border border-border text-brand-ui">
            {BUYER_FEES.map(({ key, label }) => (
              <div key={key} className="flex items-baseline justify-between gap-4 px-4 py-2.5">
                <dt className="text-text-secondary">{label}</dt>
                <dd className="tabular-nums text-text-primary">
                  {money(row[key] as number, row.currency)}
                </dd>
              </div>
            ))}
          </dl>
        </SectionCard>
      </div>

      {/*
        The answer to "why does Finance not match my Overview". Every line is a server field; the
        page adds nothing up. See `overviewBridge`.
      */}
      {bridge && (
        <SectionCard
          title="How this matches your Overview"
          description="Your Overview counts every ticket sold. This is where that money is now."
          headingLevel={3}
        >
          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
            <dl className="divide-y divide-border rounded-md border border-border text-brand-ui">
              {bridge.sold.map((line) => (
                <div
                  key={line.label}
                  className="flex items-baseline justify-between gap-4 px-4 py-2.5"
                >
                  <dt className="text-text-secondary">{line.label}</dt>
                  <dd className="whitespace-nowrap tabular-nums text-text-primary">
                    <Amount
                      digits={digits}
                      value={line.amountMinor}
                      currency={bridge.currency}
                      negative={line.negative}
                    />
                  </dd>
                </div>
              ))}
              <div className="flex items-baseline justify-between gap-4 rounded-b-md bg-background-subtle px-4 py-3">
                <dt className="font-semibold text-text-primary">After refunds and your fee</dt>
                <dd className="font-semibold tabular-nums text-text-primary">
                  {money(bridge.afterMinor, bridge.currency)}
                </dd>
              </div>
            </dl>
            <dl
              className="divide-y divide-border rounded-md border border-border text-brand-ui"
              aria-label="Where that money is now"
            >
              {bridge.where.map((line) => (
                <div
                  key={line.label}
                  className="flex items-baseline justify-between gap-4 px-4 py-2.5"
                >
                  <dt className="text-text-secondary">{line.label}</dt>
                  <dd className="whitespace-nowrap tabular-nums text-text-primary">
                    <Amount
                      digits={digits}
                      value={line.amountMinor}
                      currency={bridge.currency}
                      negative={line.negative}
                    />
                  </dd>
                </div>
              ))}
            </dl>
          </div>
          {(bridge.discountMinor !== null ||
            bridge.feesReturnedMinor !== null ||
            providerSettledEvents > 0) && (
            <p className="mt-3 text-brand-meta text-text-muted">
              {bridge.feesReturnedMinor !== null && (
                <>
                  Buyers also got back {money(bridge.feesReturnedMinor, bridge.currency)} of booking
                  and payment fees with their refunds. Those fees were never part of your sales, so
                  they do not come off here.{' '}
                </>
              )}
              {bridge.discountMinor !== null && (
                <>
                  Discounts of {money(bridge.discountMinor, bridge.currency)} come off when a show
                  is paid out.{' '}
                </>
              )}
              {providerSettledEvents > 0 && (
                <>Money your payment provider pays you directly is shown in its own section.</>
              )}
            </p>
          )}
        </SectionCard>
      )}
    </section>
  );
}

type HeldRow = PayoutSummary['heldRevenue'][number];

const HELD_COLUMNS: Column<HeldRow>[] = [
  {
    key: 'event',
    header: 'Event',
    render: (h) => <span className="font-medium">{h.eventTitle}</span>,
  },
  {
    key: 'gross',
    numeric: true,
    header: 'Ticket sales',
    className: 'whitespace-nowrap tabular-nums',
    render: (h) => money(h.grossMinor, h.currency),
  },
  {
    key: 'from',
    header: 'Payable from',
    className: 'whitespace-nowrap tabular-nums',
    render: (h) => dateOnly(h.payableFrom),
    sortable: true,
    sortValue: (h) => h.payableFrom,
  },
];

export default function FinancePage() {
  const { activeOrg, activeOrgSentenceName } = useOrg();
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['organizer', 'payout-summary', activeOrg.id],
    queryFn: () => api.payouts.summary(activeOrg.id),
  });
  /*
    The Overview's own figures, from the Overview's own query key, so the bridge quotes exactly
    what the Overview shows. Optional: if it fails, the ledger above is still true and only the
    bridge is left out.
  */
  const analyticsQ = useQuery({
    queryKey: ['analytics', 'organizer', activeOrg.id],
    queryFn: () => api.analytics.organizer(activeOrg.id),
  });

  return (
    <div className="space-y-8">
      <PageHeader
        title="Finance & payouts"
        description={`What ${activeOrgSentenceName} has earned, what has been paid, and what is still to come.`}
        // Payouts, Receipts and invoices and Refunds are this section's tabs (SectionTabs).
      />

      {/*
        The bridge to the Overview, said before any figure: the Overview counts what was sold, and
        this page follows that same money through the ledger. Without it the two screens read as
        disagreeing about one number.
      */}
      <p className="-mt-4 rounded-lg border border-border bg-background-surface px-4 py-3 text-brand-ui text-text-secondary">
        <span className="font-semibold text-text-primary">Sales so far:</span> see{' '}
        <Link
          href="/organizer"
          className="rounded-sm font-semibold text-action-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Overview
        </Link>
        . This page follows that money from held, to payable, to paid, and shows how the two match.
      </p>

      {isLoading && (
        <div className="space-y-4" role="status" aria-busy="true" aria-label="Loading finance">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <SkeletonCard key={i} variant="stat" label="Loading figure" />
            ))}
          </div>
          {/* The ladder card: a title, then rows of label and amount. */}
          <div className="space-y-3 rounded-lg border border-border bg-background-surface p-5">
            <Skeleton className="h-5 w-40" />
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="flex items-center justify-between gap-6">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-4 w-24" />
              </div>
            ))}
          </div>
        </div>
      )}

      {/*
        A failure is not a financial state. Showing an empty ladder because a request failed
        would be a reassuring lie about money.
      */}
      {isError && !isLoading && (
        <ErrorState
          message="We couldn't read your finance figures. Nothing about your money has changed."
          onRetry={() => void refetch()}
        />
      )}

      {data && !isLoading && (
        <>
          {/*
            Said before the numbers, not after, because for an organization settled through a
            connected provider these totals understate reality - possibly to zero.
          */}
          {data.excluded.providerSettledEvents > 0 && (
            <div
              role="note"
              className="flex items-start gap-3 rounded-lg border border-border bg-tint-warning p-4"
            >
              <Info className="mt-0.5 h-5 w-5 shrink-0 text-status-warning" aria-hidden />
              <p className="text-brand-ui text-text-secondary">
                <span className="font-semibold text-text-primary">
                  {data.excluded.providerSettledEvents === 1
                    ? 'One event is settled through your connected payment provider'
                    : `${data.excluded.providerSettledEvents} events are settled through your connected payment provider`}
                  .
                </span>{' '}
                That money is paid to you by the provider directly, so these figures are lower than
                your full position. It is shown separately below.
              </p>
            </div>
          )}

          {data.currencies.length === 0 ? (
            <SectionCard title="Nothing to settle yet">
              <p className="text-brand-ui text-text-secondary">
                Nothing has been sold yet, so there is nothing to settle.{' '}
                <span className="text-text-muted">
                  Figures appear here once an event has finished and its holding period has passed.
                </span>
              </p>
            </SectionCard>
          ) : (
            /*
              One block per currency, never a combined total. A rupee and a dollar do not add up,
              and a dashboard that summed them was a real defect in this product once.
            */
            <div className="space-y-10">
              {data.currencies
                .filter((row) => !emptyCurrency(row) || overviewBridge(analyticsQ.data, row))
                .map((row) => (
                  <CurrencyBlock
                    key={row.currency}
                    row={row}
                    analytics={analyticsQ.data}
                    providerSettledEvents={data.excluded.providerSettledEvents}
                    cancellationCost={data.cancellationCosts?.find(
                      (c) => c.currency === row.currency,
                    )}
                  />
                ))}
              {(() => {
                const quiet = data.currencies.filter(
                  (row) => emptyCurrency(row) && !overviewBridge(analyticsQ.data, row),
                );
                return quiet.length > 0 ? (
                  <p
                    className="text-brand-ui text-text-muted"
                    data-testid="finance-quiet-currencies"
                  >
                    Nothing to settle in {quiet.map((r) => currencyTitle(r.currency)).join(', ')}.
                  </p>
                ) : null;
              })()}
            </div>
          )}

          {data.heldRevenue.length > 0 && (
            <SectionCard
              title="Held until the show has finished"
              description={`An event's revenue becomes payable once it has finished and its holding period of ${data.holdDays} day${data.holdDays === 1 ? '' : 's'} has passed.`}
            >
              <DataTable
                caption="Revenue held until the show has finished"
                columns={HELD_COLUMNS}
                rows={data.heldRevenue}
                rowKey={(h) => `${h.eventId}-${h.currency}`}
                density="compact"
                // Three short columns read fine as a table on a phone; as cards, a busy season of
                // held events became a page several screens long.
                stickyHeader
              />
            </SectionCard>
          )}

          {/*
            Its own query and its own failure state. If the provider read fails the platform
            figures above are still true, and blanking the page would hide money we do have.
          */}
          <ProviderSettled organizationId={activeOrg.id} />

          {/*
            Limitations of the records behind EVERY figure above, not just the provider ones, so
            they are shown once and outside any route-specific card. They used to live inside the
            provider section, where an organization with no provider route never saw them at all.
          */}
          <FinanceNotices organizationId={activeOrg.id} />
        </>
      )}
    </div>
  );
}
