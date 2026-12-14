'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import {
  Activity,
  Banknote,
  CheckCircle2,
  Clock,
  Landmark,
  Percent,
  Receipt,
  Repeat,
  Ticket,
  Undo2,
  Wallet,
} from 'lucide-react';
import {
  api,
  Button,
  Card,
  DataTable,
  EmptyState,
  ErrorState,
  Input,
  MARKETS,
  PageHeader,
  SegmentedControl,
  Skeleton,
  StatCard,
  StatusPill,
  TabPanel,
  Tabs,
  money,
  titleCase,
  useToast,
  errorMessage,
  type Column,
  type MarketRevenueRow,
  type ReportCsvName,
  type PerformanceReportRange,
  type ReportRange,
  type OrganizerRevenueRow,
  type ReportSalesFigures,
  type SettlementOrgRow,
  type TaxReport,
  type TaxReportAmounts,
  type TopExperienceRow,
} from '@eticketsgo/web-kit';
import { DayColumns } from '../../../components/day-columns';
import { MoneyStatusPill } from '../../../components/money-status';
import { fillDays } from '../../../lib/day-series';
import { countWords, noTaxDocuments } from '../../../lib/tax-report';
import { MoneySection } from '../../../components/finance-ui';
import { processingSplitLines } from '../../../lib/processing-fees';

// ─────────────────────────── Shared helpers ───────────────────────────

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}
const TODAY = new Date().toISOString().slice(0, 10);

/*
  ── TEN EQUAL BUTTONS ARE NOT A MENU ─────────────────────────────────────────────────
  Every report was a button in one undifferentiated row, so finding "who owes us money" meant
  reading all ten. They are three different jobs - what was sold, what is owed, and how the
  platform is doing - and each tab now says which job it belongs to in its panel heading.

  "By market" comes first and opens by default. It is the question somebody arrives with, and
  it is the one the page used to answer only by implication: a single INR block, with no way to
  tell a platform that sells nowhere else from a report that had dropped the other markets.
*/
const TABS = [
  { key: 'by-market', label: 'By market', group: 'Sales' },
  { key: 'daily-revenue', label: 'Day by day', group: 'Sales' },
  { key: 'organizer-revenue', label: 'By organizer', group: 'Sales' },
  { key: 'top-experiences', label: 'Top experiences', group: 'Sales' },
  { key: 'settlement', label: 'Settlement', group: 'Money owed' },
  { key: 'refunds', label: 'Refunds', group: 'Money owed' },
  { key: 'platform-fees', label: 'Fees', group: 'Money owed' },
  { key: 'tax', label: 'Tax', group: 'Money owed' },
  { key: 'growth', label: 'Growth', group: 'Platform health' },
  { key: 'payment-health', label: 'Payments', group: 'Platform health' },
] as const;
type TabKey = (typeof TABS)[number]['key'];

/*
  The quick windows the reports API supports: any from/to of whole days. "Custom" opens the two
  date fields; a preset applies at once, because choosing it IS the decision.
*/
const PRESETS = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: 'custom', label: 'Custom' },
] as const;
type Preset = (typeof PRESETS)[number]['value'];

function ExportCsvButton({
  report,
  params,
}: {
  report: ReportCsvName;
  params?: PerformanceReportRange & { limit?: number };
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="outline"
      size="sm"
      className="shrink-0 whitespace-nowrap"
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await api.admin.reports.downloadCsv(report, params);
        } catch (e) {
          toast.push(errorMessage(e), 'error');
        } finally {
          setBusy(false);
        }
      }}
    >
      Export CSV
    </Button>
  );
}

/** Wrap a section's query state into loading / error / empty / content. */
function Section<T>({
  query,
  isEmpty,
  children,
}: {
  query: { isLoading: boolean; isError: boolean; data: T | undefined; refetch: () => void };
  isEmpty?: (data: T) => boolean;
  children: (data: T) => ReactNode;
}) {
  if (query.isLoading) {
    return (
      <div className="space-y-4" role="status" aria-busy="true" aria-label="Loading report">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-24 w-full" />
          ))}
        </div>
        <Skeleton className="h-56 w-full" />
      </div>
    );
  }
  if (query.isError)
    return <ErrorState message="We couldn't load this report." onRetry={() => query.refetch()} />;
  if (!query.data) return null;
  if (isEmpty?.(query.data))
    return (
      <EmptyState
        title="Nothing in this range"
        hint="Nothing was recorded between these dates. Try a longer window."
      />
    );
  return <>{children(query.data)}</>;
}

/** Four figures in a row: two across on a tablet, one on a phone. */
function StatGrid({ children, cols = 4 }: { children: ReactNode; cols?: 2 | 3 | 4 }) {
  const lg = cols === 4 ? 'xl:grid-cols-4' : cols === 3 ? 'lg:grid-cols-3' : '';
  return <div className={`grid grid-cols-1 gap-4 sm:grid-cols-2 ${lg}`}>{children}</div>;
}

/**
 * The money figures every sales report leads with, in the same words and order everywhere.
 *
 * Online sales only, as a payout settles them. Top row: what was sold, what came back out of
 * ticket sales, and what is left. Bottom row: the two fees charged on those sales - the platform's
 * booking fee and payment processing (the provider's charge, passed through, so never under a
 * platform heading) - and what a cancellation gave back beyond the ticket: fees, and tax that was
 * added on top. None of that was in gross sales, so none of it comes off net. Cash taken at the
 * venue is a line of its own: the platform never held it and never pays it out.
 *
 * Every figure is the API's own field for ONE currency. Nothing here is added up in the browser.
 */
/**
 * A money figure that stays on one line from tablet width up. At 1440px a four-across row left
 * "Rs 5,448.54" too narrow and the digits broke across two lines; on a phone the card is the
 * full width and may still wrap a very large amount rather than overflow it.
 */
function Figure({ children }: { children: ReactNode }) {
  return <span className="sm:whitespace-nowrap">{children}</span>;
}

function MoneyStats({ currency, f }: { currency: string; f: ReportSalesFigures }) {
  return (
    <div className="space-y-4">
      <StatGrid cols={3}>
        <StatCard
          label="Gross sales"
          value={<Figure>{money(f.grossMinor, currency)}</Figure>}
          icon={Ticket}
          tile="blue"
          hint="Online ticket value before coupons, fees not included"
        />
        <StatCard
          label="Ticket refunds"
          value={<Figure>{money(f.ticketRefundsMinor, currency)}</Figure>}
          icon={Undo2}
          tile="rose"
          hint="Refunds taken out of ticket sales"
        />
        <StatCard
          label="Net sales"
          value={<Figure>{money(f.netMinor, currency)}</Figure>}
          icon={Wallet}
          tile="teal"
          hint={
            f.lostChargebacksMinor !== 0
              ? `Gross sales less ${money(f.discountMinor, currency)} coupons, ticket refunds and ${money(f.lostChargebacksMinor, currency)} lost chargebacks`
              : `Gross sales less ${money(f.discountMinor, currency)} coupons and ticket refunds`
          }
        />
      </StatGrid>
      {/* Two across, not four: four cards at 1440px were too narrow for the amounts. */}
      <StatGrid cols={2}>
        <StatCard
          label="Booking fees (ETicketsGo)"
          value={<Figure>{money(f.bookingFeesMinor, currency)}</Figure>}
          icon={Percent}
          tile="purple"
          hint="Charged on online sales"
        />
        <StatCard
          label="Payment processing"
          value={<Figure>{money(f.paymentFeesMinor, currency)}</Figure>}
          icon={Landmark}
          tile="amber"
          hint="Razorpay or Stripe charge, passed through"
        />
        <StatCard
          label="Fees given back"
          value={<Figure>{money(f.feesGivenBackMinor, currency)}</Figure>}
          icon={Undo2}
          tile="rose"
          hint="Fees returned to buyers on cancellations"
        />
        <StatCard
          label="Added tax given back"
          value={<Figure>{money(f.taxGivenBackMinor, currency)}</Figure>}
          icon={Receipt}
          tile="rose"
          hint="Tax added on top of the price, returned with refunds"
        />
      </StatGrid>
      <ul className="space-y-1 text-brand-meta tabular-nums text-text-muted">
        {f.organizerFeeMinor !== 0 && (
          <li>Organizers paid {money(f.organizerFeeMinor, currency)} of these fees.</li>
        )}
        <li>Total refunded to buyers: {money(f.refundedToBuyersMinor, currency)}.</li>
        {f.lostChargebacksMinor !== 0 && (
          <li>
            Lost chargebacks: {money(f.lostChargebacksMinor, currency)}, taken off net as a payout
            takes them.
          </li>
        )}
        <li>
          Net sales does not take off fees organizers paid. Net to organizer on the By organizer tab
          does, as a payout does.
        </li>
        {f.cashBookings > 0 && (
          <li>
            Collected at the venue (not paid out): {money(f.cashCollectedMinor, currency)} from{' '}
            {f.cashBookings.toLocaleString()} cash booking{f.cashBookings === 1 ? '' : 's'}. Not in
            the figures above.
          </li>
        )}
      </ul>
    </div>
  );
}

// ─────────────────────────── Sections ───────────────────────────

/**
 * Which countries price in a currency, so a block can say "India" and not only "INR".
 *
 * A currency is not a country. INR is India alone, and USD is the United States today and one
 * of several dollar markets the day a second is configured - so the label is built from the
 * market list rather than assumed, and a shared currency names every country that uses it.
 */
const COUNTRIES_BY_CURRENCY = new Map<string, string[]>();
for (const m of MARKETS) {
  COUNTRIES_BY_CURRENCY.set(m.currency, [...(COUNTRIES_BY_CURRENCY.get(m.currency) ?? []), m.name]);
}
function currencyLabel(currency: string): string {
  const countries = COUNTRIES_BY_CURRENCY.get(currency);
  return countries?.length ? `${countries.join(' / ')} - ${currency}` : currency;
}

/*
  Shown even when there is only ONE block.

  It used to be hidden for a single-currency platform, on the reasoning that a heading over one
  thing says nothing. It says the most important thing: WHICH market these figures are. A page
  of rupee totals with no heading reads as "the platform", and an operator cannot tell it from a
  report that has silently lost every other market.
*/
function CurrencyHeading({ currency }: { currency: string }) {
  return (
    <h3 className="flex items-center gap-2 text-brand-eyebrow uppercase text-text-muted">
      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-action-primary" />
      {currencyLabel(currency)}
    </h3>
  );
}

/**
 * One card per country, and a named line for every market that sold nothing.
 *
 * ── WHY CARDS AND NOT A TABLE ──────────────────────────────────────────────────────
 * The figures are gross, fees, refunds, net, bookings, organizers and events - seven columns,
 * which is how the admin console came to scroll sideways everywhere. A market is also not a row
 * somebody scans past: there are a handful of them, and each one is a small report. So each
 * gets a card, and the currency symbol sits on every amount inside it, because two cards on the
 * same screen are in two different currencies.
 */
function MarketCard({ row }: { row: MarketRevenueRow }) {
  return (
    <Card
      title={row.country}
      action={
        <div className="flex items-center gap-2">
          {!row.configured && <StatusPill tone="warning">Not a configured market</StatusPill>}
          <StatusPill tone="neutral" dot={false}>
            {row.currency}
          </StatusPill>
        </div>
      }
    >
      <MoneyStats currency={row.currency} f={row} />
      <p className="mt-4 text-brand-meta tabular-nums text-text-muted">
        {row.bookings.toLocaleString()} booking{row.bookings === 1 ? '' : 's'} -{' '}
        {row.organizers.toLocaleString()} organizer{row.organizers === 1 ? '' : 's'} -{' '}
        {row.events.toLocaleString()} event{row.events === 1 ? '' : 's'}
      </p>
      {!row.configured && (
        <p className="mt-2 text-brand-meta text-status-warning">
          A venue here holds a country the platform has no currency, payment routing or fee
          configuration for. Check the venue address.
        </p>
      )}
    </Card>
  );
}

function ByMarketSection({ range }: { range: PerformanceReportRange }) {
  const query = useQuery({
    queryKey: ['admin', 'reports', 'by-market', range],
    queryFn: () => api.admin.reports.byMarket(range),
  });
  return (
    <Section query={query}>
      {(d) => {
        const active = (m: MarketRevenueRow) =>
          m.bookings > 0 || m.cashBookings > 0 || m.refundedToBuyersMinor > 0;
        const trading = d.markets.filter(active);
        const idle = d.markets.filter((m) => !active(m));
        return (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-brand-ui text-text-secondary">
                {trading.length === 0
                  ? 'No market sold a ticket in this range.'
                  : `Selling in ${trading.length} of ${MARKETS.length} configured market${
                      MARKETS.length === 1 ? '' : 's'
                    }. Each amount is in that market's own currency - nothing on this page adds two currencies together.`}
              </p>
              <ExportCsvButton report="by-market" params={range} />
            </div>

            {trading.map((m) => (
              <MarketCard key={`${m.country}:${m.currency}`} row={m} />
            ))}

            {idle.length > 0 && (
              <Card title="Configured, with nothing sold in this range">
                {/*
                  The point of the whole section. A market with no sales used to be absent, and an
                  absent market is indistinguishable from a broken report - which is exactly the
                  question that got asked about a page showing only rupees.
                */}
                <ul className="divide-y divide-border">
                  {idle.map((m) => (
                    <li
                      key={`${m.country}:${m.currency}`}
                      className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-brand-ui"
                    >
                      <span className="font-medium text-text-primary">{m.country}</span>
                      <StatusPill tone="neutral" size="sm">
                        {m.currency} - nothing sold
                      </StatusPill>
                    </li>
                  ))}
                </ul>
              </Card>
            )}
          </div>
        );
      }}
    </Section>
  );
}

function DailyRevenueSection({ range }: { range: PerformanceReportRange }) {
  const query = useQuery({
    queryKey: ['admin', 'reports', 'daily-revenue', range],
    queryFn: () => api.admin.reports.dailyRevenue(range),
  });
  return (
    <Section query={query} isEmpty={(d) => d.byCurrency.length === 0}>
      {(d) => (
        <div className="space-y-8">
          {d.byCurrency.map((c) => {
            /* Scaled within its own currency - a shared axis would compare paise to cents. */
            const days = fillDays(
              c.series.map((s) => ({ day: s.day, value: s.grossMinor })),
              d.from ?? range.from,
              d.to ?? range.to,
              (day) => ({ day, value: 0 }),
            );
            return (
              <div key={c.currency} className="space-y-4">
                <CurrencyHeading currency={c.currency} />
                <MoneyStats currency={c.currency} f={c.totals} />
                <Card
                  title={`Gross sales by day - ${currencyLabel(c.currency)}`}
                  action={<ExportCsvButton report="daily-revenue" params={range} />}
                >
                  <DayColumns
                    label={`Gross sales by day in ${c.currency}`}
                    points={days.map((p) => ({ ...p, display: money(p.value, c.currency) }))}
                  />
                </Card>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

/** Lower-cased names that more than one organization in the list carries. */
function sharedNames(rows: OrganizerRevenueRow[]): Set<string> {
  const ids = new Map<string, Set<string>>();
  for (const o of rows) {
    const name = o.organizationName.trim().toLowerCase();
    ids.set(name, (ids.get(name) ?? new Set()).add(o.organizationId));
  }
  return new Set([...ids].filter(([, set]) => set.size > 1).map(([name]) => name));
}

function OrganizerRevenueSection({ range }: { range: PerformanceReportRange }) {
  const query = useQuery({
    queryKey: ['admin', 'reports', 'organizer-revenue', range],
    queryFn: () => api.admin.reports.organizerRevenue({ ...range, limit: 50 }),
  });
  /*
    The currency is part of every amount, and also its own line under the organizer. An
    organization trading in two markets appears once per market, and sorting "Gross sales" across
    the table orders rows of one currency meaningfully only - so the currency is never hidden.
  */
  const columns = (dupes: Set<string>): Column<OrganizerRevenueRow>[] => [
    {
      key: 'org',
      header: 'Organizer',
      render: (o) => (
        <div className="min-w-[13rem] max-w-[18rem] space-y-0.5">
          <Link
            href={`/admin/organizers/${encodeURIComponent(o.organizationId)}`}
            className="font-medium text-text-primary underline-offset-2 hover:underline"
          >
            {o.organizationName}
          </Link>
          <p className="text-brand-meta text-text-muted">
            {o.currency} - {o.bookings.toLocaleString()} booking{o.bookings === 1 ? '' : 's'}
          </p>
          {/*
            Organization names are not unique: two accounts can register the same name, and did.
            The contact email and the start of the id tell the rows apart.
          */}
          <p className="break-words text-brand-meta text-text-muted">
            {o.organizationContactEmail ?? 'No contact email'}
          </p>
          <p className="text-brand-meta text-text-muted">id {o.organizationId.slice(0, 8)}</p>
          {dupes.has(o.organizationName.trim().toLowerCase()) && (
            <div className="w-fit">
              <StatusPill tone="warning" size="sm">
                Same name as another organizer
              </StatusPill>
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'gross',
      numeric: true,
      header: 'Gross sales',
      className: 'tabular-nums',
      render: (o) => (
        <div className="space-y-0.5">
          <p>{money(o.grossMinor, o.currency)}</p>
          {o.cashBookings > 0 && (
            <p className="text-brand-meta text-text-muted">
              Plus {money(o.cashCollectedMinor, o.currency)} collected at the venue (not paid out)
            </p>
          )}
        </div>
      ),
      sortable: true,
      sortValue: (o) => o.grossMinor,
    },
    /*
      One column: the booking fee is ETicketsGo's, payment processing is the provider's charge
      passed through. Never added together, never under a platform heading. The fee columns hold
      the whole fee whatever the fee mode, so this says "charged", not "paid by buyers".
    */
    {
      key: 'fees',
      numeric: true,
      header: 'Fees charged',
      className: 'tabular-nums',
      render: (o) => (
        <div className="space-y-0.5 whitespace-nowrap">
          <p>Booking (ETicketsGo) {money(o.bookingFeesMinor, o.currency)}</p>
          <p className="text-brand-meta text-text-muted">
            Payment processing {money(o.paymentFeesMinor, o.currency)}
          </p>
          {o.organizerFeeMinor !== 0 && (
            <p className="text-brand-meta text-text-muted">
              Organizer paid {money(o.organizerFeeMinor, o.currency)} of these
            </p>
          )}
        </div>
      ),
      sortable: true,
      sortValue: (o) => o.bookingFeesMinor,
    },
    {
      key: 'refunds',
      numeric: true,
      header: 'Ticket refunds',
      className: 'tabular-nums',
      render: (o) => (
        <div className="space-y-0.5">
          <p>{money(o.ticketRefundsMinor, o.currency)}</p>
          {o.refundedToBuyersMinor !== o.ticketRefundsMinor && (
            <p className="text-brand-meta text-text-muted">
              {money(o.refundedToBuyersMinor, o.currency)} to buyers
              {o.feesGivenBackMinor !== 0 &&
                `, incl. ${money(o.feesGivenBackMinor, o.currency)} fees`}
              {o.taxGivenBackMinor !== 0 && `, ${money(o.taxGivenBackMinor, o.currency)} added tax`}
            </p>
          )}
        </div>
      ),
      sortable: true,
      sortValue: (o) => o.ticketRefundsMinor,
    },
    // Not the market report's net: this one is what a payout settles, so it also takes off
    // discounts and the organizer's own fee.
    {
      key: 'net',
      numeric: true,
      header: 'Net to organizer',
      className: 'tabular-nums',
      render: (o) => (
        <div className="space-y-0.5">
          <p className="font-semibold">{money(o.netMinor, o.currency)}</p>
          {o.discountMinor !== 0 && (
            <p className="text-brand-meta text-text-muted">
              after {money(o.discountMinor, o.currency)} discounts
            </p>
          )}
          {o.organizerFeeMinor !== 0 && (
            <p className="text-brand-meta text-text-muted">
              after {money(o.organizerFeeMinor, o.currency)} organizer fee
            </p>
          )}
          {o.lostChargebacksMinor !== 0 && (
            <p className="text-brand-meta text-text-muted">
              after {money(o.lostChargebacksMinor, o.currency)} lost chargebacks
            </p>
          )}
        </div>
      ),
      sortable: true,
      sortValue: (o) => o.netMinor,
    },
  ];
  return (
    <Section query={query} isEmpty={(d) => d.organizers.length === 0}>
      {(d) => (
        <Card
          title="Sales by organizer"
          action={<ExportCsvButton report="organizer-revenue" params={{ ...range, limit: 50 }} />}
        >
          <p className="mb-4 text-brand-ui text-text-secondary">
            Net to organizer is the payout arithmetic applied to online sales and refunds in this
            range: gross sales less discounts, the organizer fee, ticket refunds and lost
            chargebacks. Fees and added tax a cancellation gave back were never part of gross sales,
            so they are not taken off. Hold periods, events paid by a provider transfer and events
            not yet finished are not modelled, so an actual payout can differ.
          </p>
          <DataTable
            caption="Sales by organizer"
            columns={columns(sharedNames(d.organizers))}
            rows={d.organizers}
            rowKey={(o) => `${o.organizationId}:${o.currency}`}
            density="compact"
            mobile="cards"
            stickyHeader
          />
        </Card>
      )}
    </Section>
  );
}

function SettlementSection() {
  const query = useQuery({
    queryKey: ['admin', 'reports', 'settlement'],
    queryFn: () => api.admin.reports.settlement(),
  });
  // Every amount in its own currency: payouts are one per currency, and were all printed as rupees.
  const columns: Column<SettlementOrgRow>[] = [
    { key: 'org', header: 'Organizer', render: (o) => o.organizationName },
    {
      key: 'outstanding',
      header: 'Outstanding',
      className: 'whitespace-nowrap tabular-nums',
      render: (o) => (
        <div className="space-y-0.5">
          <p className="font-semibold text-text-primary">{money(o.outstandingMinor, o.currency)}</p>
          <p className="text-brand-meta text-text-muted">
            {o.outstandingCount} open payout{o.outstandingCount === 1 ? '' : 's'}
          </p>
        </div>
      ),
      sortable: true,
      sortValue: (o) => o.outstandingMinor,
    },
    {
      key: 'paid',
      numeric: true,
      header: 'Paid',
      className: 'whitespace-nowrap tabular-nums',
      render: (o) => (
        <div className="space-y-0.5">
          <p>{money(o.paidMinor, o.currency)}</p>
          <p className="text-brand-meta text-text-muted">
            {o.paidCount} settled payout{o.paidCount === 1 ? '' : 's'}
          </p>
        </div>
      ),
      sortable: true,
      sortValue: (o) => o.paidMinor,
    },
  ];
  return (
    <Section query={query} isEmpty={(d) => d.byCurrency.length === 0}>
      {(d) => (
        <div className="space-y-8">
          {d.byCurrency.map((c) => (
            <div key={c.currency} className="space-y-4">
              <CurrencyHeading currency={c.currency} />
              <StatGrid cols={3}>
                <StatCard
                  label="Outstanding (unpaid)"
                  value={money(c.totals.outstandingMinor, c.currency)}
                  icon={Clock}
                  tile="amber"
                  tone={c.totals.outstandingMinor > 0 ? 'warning' : 'neutral'}
                />
                <StatCard
                  label="Paid out"
                  value={money(c.totals.paidMinor, c.currency)}
                  icon={Banknote}
                  tile="teal"
                />
                <StatCard
                  label="Total payouts"
                  value={c.totals.payoutCount.toLocaleString()}
                  icon={Receipt}
                  tile="blue"
                />
              </StatGrid>
              <Card
                title={`Settlement by organizer - ${currencyLabel(c.currency)}`}
                action={<ExportCsvButton report="settlement" />}
              >
                <DataTable
                  caption={`Settlement by organizer in ${c.currency}`}
                  columns={columns}
                  rows={c.byOrg}
                  rowKey={(o) => o.organizationId}
                  density="compact"
                  mobile="cards"
                />
              </Card>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

function RefundsSection({ range }: { range: ReportRange }) {
  const query = useQuery({
    queryKey: ['admin', 'reports', 'refunds', range],
    queryFn: () => api.admin.reports.refunds(range),
  });
  return (
    <Section query={query} isEmpty={(d) => d.byCurrency.length === 0}>
      {(d) => (
        <div className="space-y-8">
          {d.byCurrency.map((c) => {
            const days = fillDays(
              c.byDay.map((r) => ({ day: r.day, value: r.amountMinor })),
              d.from ?? range.from,
              d.to ?? range.to,
              (day) => ({ day, value: 0 }),
            );
            return (
              <div key={c.currency} className="space-y-4">
                <CurrencyHeading currency={c.currency} />
                <StatGrid cols={2}>
                  <StatCard
                    label="Refunds completed"
                    value={c.totals.count.toLocaleString()}
                    icon={CheckCircle2}
                    tile="teal"
                  />
                  <StatCard
                    label="Returned to buyers"
                    value={money(c.totals.amountMinor, c.currency)}
                    icon={Undo2}
                    tile="rose"
                    hint="Ticket price plus any fees and added tax given back"
                  />
                </StatGrid>
                <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                  <Card title={`By status - ${c.currency}`}>
                    {c.byStatus.length === 0 ? (
                      <EmptyState title="No refunds in this range" compact />
                    ) : (
                      <ul className="divide-y divide-border text-brand-ui">
                        {c.byStatus.map((s) => (
                          <li
                            key={s.status}
                            className="flex flex-wrap items-center justify-between gap-2 py-2.5"
                          >
                            <MoneyStatusPill entity="refund" status={s.status} />
                            <span className="tabular-nums text-text-secondary">
                              {s.count.toLocaleString()} - {money(s.amountMinor, c.currency)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </Card>
                  <Card
                    title={`Completed by day - ${c.currency}`}
                    action={<ExportCsvButton report="refunds" params={range} />}
                  >
                    <DayColumns
                      label={`Completed refunds by day in ${c.currency}`}
                      points={days.map((p) => ({ ...p, display: money(p.value, c.currency) }))}
                      emptyText="No completed refunds in this range."
                    />
                  </Card>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

/*
  The booking fee is the platform's income. Payment processing is shown beside it and never
  inside it: it is what Razorpay or Stripe charge, passed through. The chart is the booking fee.
*/
function PlatformFeesSection({ range }: { range: ReportRange }) {
  const query = useQuery({
    queryKey: ['admin', 'reports', 'platform-fees', range],
    queryFn: () => api.admin.reports.platformFees(range),
  });
  return (
    <Section query={query} isEmpty={(d) => d.byCurrency.length === 0}>
      {(d) => (
        <div className="space-y-8">
          {d.byCurrency.map((c) => {
            const days = fillDays(
              c.series.map((s) => ({ day: s.day, value: s.bookingFeesMinor })),
              d.from ?? range.from,
              d.to ?? range.to,
              (day) => ({ day, value: 0 }),
            );
            return (
              <div key={c.currency} className="space-y-4">
                <CurrencyHeading currency={c.currency} />
                <StatGrid>
                  <StatCard
                    label="Booking fees (ETicketsGo)"
                    value={money(c.totals.bookingFeesMinor, c.currency)}
                    icon={Percent}
                    tile="purple"
                    hint="The platform's fee on online sales"
                  />
                  <StatCard
                    label="Processing fees collected"
                    value={money(c.totals.paymentFeesMinor, c.currency)}
                    icon={Landmark}
                    tile="amber"
                    hint="Charged on each booking. The provider's own cost is below"
                  />
                  <StatCard
                    label="Paid by organizers"
                    value={money(c.totals.organizerFeeMinor, c.currency)}
                    icon={Banknote}
                    tile="blue"
                    hint="The part of these fees organizers paid, not buyers"
                  />
                  <StatCard
                    label="Fees given back"
                    value={money(c.totals.feesGivenBackMinor, c.currency)}
                    icon={Undo2}
                    tile="rose"
                    hint="Fees returned to buyers on cancellations"
                  />
                </StatGrid>
                {c.processing && (
                  <MoneySection
                    title={`Processing: collected vs provider cost - ${c.currency}`}
                    description="Bookings confirmed in this range with a captured payment. Booking fees are not in these figures."
                    testId={`processing-split-${c.currency}`}
                    lines={processingSplitLines(c.processing, (v) => money(v, c.currency))}
                  />
                )}
                <Card title={`Booking fees by day - ${c.currency}`}>
                  <DayColumns
                    label={`Booking fees by day in ${c.currency}`}
                    points={days.map((p) => ({ ...p, display: money(p.value, c.currency) }))}
                  />
                </Card>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

type TaxBlock = TaxReport['byCurrency'][number];

/** The three tax columns every tax table shares, in one currency. */
function taxColumns<T extends TaxReportAmounts>(currency: string): Column<T>[] {
  return [
    {
      key: 'charged',
      header: 'Tax charged',
      className: 'whitespace-nowrap tabular-nums',
      render: (r) => money(r.chargedMinor, currency),
    },
    {
      key: 'reversed',
      header: 'Tax given back',
      className: 'whitespace-nowrap tabular-nums',
      render: (r) => money(r.reversedMinor, currency),
    },
    {
      key: 'net',
      numeric: true,
      header: 'Net tax',
      className: 'whitespace-nowrap tabular-nums',
      render: (r) => <span className="font-semibold">{money(r.netMinor, currency)}</span>,
    },
  ];
}

function percent(basisPoints: number): string {
  return `${(basisPoints / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}%`;
}

function TaxTables({ c }: { c: TaxBlock }) {
  const rateColumns: Column<TaxBlock['breakdown'][number]>[] = [
    {
      key: 'tax',
      numeric: true,
      header: 'Tax',
      render: (b) => <span className="font-medium text-text-primary">{b.label}</span>,
    },
    {
      key: 'rate',
      header: 'Rate',
      className: 'tabular-nums',
      render: (b) => percent(b.rateBasisPoints),
    },
    {
      key: 'base',
      header: 'Taxed value',
      className: 'whitespace-nowrap tabular-nums',
      render: (b) => money(b.netBaseMinor, c.currency),
    },
    ...taxColumns<TaxBlock['breakdown'][number]>(c.currency),
  ];
  const placeColumns: Column<TaxBlock['byPlace'][number]>[] = [
    {
      key: 'place',
      header: 'State',
      render: (p) => (
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium text-text-primary">{p.region ?? 'State not set'}</p>
          <p className="text-brand-meta text-text-muted">{p.country ?? 'Country not set'}</p>
        </div>
      ),
    },
    ...taxColumns<TaxBlock['byPlace'][number]>(c.currency),
  ];
  const monthColumns: Column<TaxBlock['byMonth'][number]>[] = [
    {
      key: 'month',
      header: 'Month',
      className: 'whitespace-nowrap',
      render: (m) =>
        new Date(`${m.month}-01T00:00:00.000Z`).toLocaleDateString(undefined, {
          month: 'long',
          year: 'numeric',
          timeZone: 'UTC',
        }),
    },
    ...taxColumns<TaxBlock['byMonth'][number]>(c.currency),
  ];
  if (c.breakdown.length === 0) {
    return <EmptyState title="No tax on documents issued in this range" compact />;
  }
  return (
    <div className="space-y-4">
      <Card title={`By tax and rate - ${c.currency}`}>
        <DataTable
          caption={`Tax by tax and rate in ${c.currency}`}
          columns={rateColumns}
          rows={c.breakdown}
          rowKey={(b) => `${b.label}|${b.rateBasisPoints}`}
          density="compact"
          mobile="cards"
        />
      </Card>
      <div className="space-y-4">
        <Card title={`By month - ${c.currency}`}>
          <DataTable
            caption={`Tax by month in ${c.currency}`}
            columns={monthColumns}
            rows={c.byMonth}
            rowKey={(m) => m.month}
            density="compact"
            mobile="cards"
          />
        </Card>
        <Card title={`By state of the venue - ${c.currency}`}>
          <DataTable
            caption={`Tax by state of the venue in ${c.currency}`}
            columns={placeColumns}
            rows={c.byPlace}
            rowKey={(p) => `${p.country ?? ''}|${p.region ?? ''}`}
            density="compact"
            mobile="cards"
          />
        </Card>
      </div>
    </div>
  );
}

/*
  ── TAX IS READ FROM THE DOCUMENTS ───────────────────────────────────────────────────
  "Tax collected" was the tax on every booking confirmed in the range. A refund or a cancelled
  cash sale gives tax back on a credit note, and that figure never saw it. The API now reads the
  invoices and credit notes issued in the range, so the page shows the three figures a person
  checks a return against: charged, given back, and net. Every figure is an API field.
*/
function TaxSection({ range }: { range: ReportRange }) {
  const query = useQuery({
    queryKey: ['admin', 'reports', 'tax', range],
    queryFn: () => api.admin.reports.tax(range),
  });
  return (
    <Section query={query}>
      {(d) => (
        <div className="space-y-6">
          <div
            role="note"
            className="flex items-start gap-3 rounded-lg border border-border bg-tint-warning p-4 text-brand-ui"
          >
            <Landmark className="mt-0.5 h-5 w-5 shrink-0 text-status-warning" aria-hidden />
            <div>
              <p className="font-semibold text-status-warning">
                {d.taxModelled ? 'Tax on invoices and credit notes' : 'No tax rule is active'}
              </p>
              <p className="mt-1 text-text-secondary">{d.note}</p>
              {/* With nothing below, the note's "Any tax below is..." pointed at an empty page. */}
              {noTaxDocuments(d.byCurrency) && (
                <p className="mt-1 text-text-primary" data-testid="tax-no-documents">
                  No tax invoices or credit notes in this range.
                </p>
              )}
            </div>
          </div>
          {/*
            An API older than this page sends one "tax collected" figure and none of the
            documents' figures. Say so rather than draw tables from fields that are not there.
          */}
          {d.byCurrency.some((c) => typeof c.netTaxMinor !== 'number') && (
            <EmptyState
              title="This report needs a newer server"
              hint="The server has not been updated to read tax from invoices and credit notes yet."
            />
          )}
          {/* One block per currency: GST in rupees and sales tax in dollars are two figures. */}
          {d.byCurrency
            .filter((c) => typeof c.netTaxMinor === 'number')
            .map((c) => (
              <div key={c.currency} className="space-y-4">
                <CurrencyHeading currency={c.currency} />
                <StatGrid cols={3}>
                  <StatCard
                    label="Tax charged"
                    value={money(c.taxChargedMinor, c.currency)}
                    hint={`On ${countWords(c.invoices, 'invoice or receipt', 'invoices and receipts')}`}
                    icon={Receipt}
                    tile="teal"
                  />
                  <StatCard
                    label="Tax given back"
                    value={money(c.taxReversedMinor, c.currency)}
                    hint={`On ${countWords(c.creditNotes, 'credit note', 'credit notes')}`}
                    icon={Undo2}
                    tile="amber"
                  />
                  <StatCard
                    label="Net tax"
                    value={money(c.netTaxMinor, c.currency)}
                    hint="Tax charged minus tax given back"
                    icon={Landmark}
                    tile="blue"
                  />
                </StatGrid>
                <TaxTables c={c} />
                <Card title={`Sales in this range - ${c.currency}`}>
                  <p className="mb-4 text-brand-ui text-text-secondary">
                    Bookings confirmed in this range, before refunds. For context only: the tax
                    above is read from the documents, not from these figures.
                  </p>
                  <StatGrid>
                    <StatCard
                      label="Ticket sales"
                      value={money(c.grossMinor, c.currency)}
                      icon={Ticket}
                      tile="blue"
                      hint={
                        c.cashSalesMinor
                          ? `Includes ${money(c.cashSalesMinor, c.currency)} collected at the venue in cash, which carries tax too`
                          : 'Online and cash sales'
                      }
                    />
                    <StatCard
                      label="Booking fees (ETicketsGo)"
                      value={money(c.bookingFeesMinor, c.currency)}
                      icon={Percent}
                      tile="purple"
                    />
                    <StatCard
                      label="Payment processing"
                      value={money(c.paymentFeesMinor, c.currency)}
                      icon={Landmark}
                      tile="amber"
                      hint="Passed through to Razorpay or Stripe"
                    />
                    <StatCard
                      label="Ticket sales plus fees charged"
                      hint="Whoever paid the fees. Not what buyers paid"
                      value={money(c.taxableBaseMinor, c.currency)}
                      icon={Banknote}
                      tile="teal"
                    />
                  </StatGrid>
                </Card>
              </div>
            ))}
        </div>
      )}
    </Section>
  );
}

function TopExperiencesSection({ range }: { range: PerformanceReportRange }) {
  const query = useQuery({
    queryKey: ['admin', 'reports', 'top-experiences', range],
    queryFn: () => api.admin.reports.topExperiences({ ...range, limit: 20 }),
  });
  const columns: Column<TopExperienceRow>[] = [
    {
      key: 'title',
      header: 'Experience',
      render: (e) => (
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium text-text-primary">{e.movieTitle ?? e.title}</p>
          <p className="text-brand-meta text-text-muted">{titleCase(e.experienceType)}</p>
        </div>
      ),
    },
    {
      key: 'bookings',
      header: 'Bookings',
      className: 'tabular-nums',
      render: (e) => (
        <div className="space-y-0.5">
          <p>{e.bookings.toLocaleString()}</p>
          {e.venueBookings > 0 && (
            <p className="text-brand-meta text-text-muted">
              {e.onlineBookings.toLocaleString()} online, {e.venueBookings.toLocaleString()} at the
              venue
            </p>
          )}
        </div>
      ),
      sortable: true,
      sortValue: (e) => e.bookings,
    },
    // The currency is in the amount, as in Organizer Revenue: rows in two currencies never add.
    {
      key: 'online',
      numeric: true,
      header: 'Online sales',
      className: 'whitespace-nowrap tabular-nums',
      render: (e) => <span className="font-semibold">{money(e.onlineSalesMinor, e.currency)}</span>,
      sortable: true,
      sortValue: (e) => e.onlineSalesMinor,
    },
    {
      key: 'venue',
      numeric: true,
      header: 'Sold at the venue',
      className: 'whitespace-nowrap tabular-nums',
      render: (e) => money(e.venueSalesMinor, e.currency),
      sortable: true,
      sortValue: (e) => e.venueSalesMinor,
    },
  ];
  return (
    <Section query={query} isEmpty={(d) => d.experiences.length === 0}>
      {(d) => (
        <Card title="Top experiences">
          <p className="mb-4 text-brand-ui text-text-secondary" data-testid="top-experiences-note">
            {d.note}
          </p>
          <DataTable
            caption="Top experiences"
            columns={columns}
            rows={d.experiences}
            rowKey={(e) => `${e.eventId}:${e.currency}`}
            density="compact"
            mobile="cards"
          />
        </Card>
      )}
    </Section>
  );
}

function GrowthSection({ range }: { range: PerformanceReportRange }) {
  const query = useQuery({
    queryKey: ['admin', 'reports', 'growth', range],
    queryFn: () => api.admin.reports.growth(range),
  });
  return (
    <Section query={query}>
      {(d) => {
        const counts = (rows: { day: string; count: number }[]) =>
          fillDays(
            rows.map((r) => ({ day: r.day, value: r.count })),
            d.from ?? range.from,
            d.to ?? range.to,
            (day) => ({ day, value: 0 }),
          ).map((p) => ({ ...p, display: p.value.toLocaleString() }));
        return (
          <div className="space-y-5">
            <StatGrid cols={3}>
              <StatCard
                label="Repeat-customer rate"
                value={`${d.retention.rate}%`}
                hint={`${d.retention.repeatCustomers.toLocaleString()} of ${d.retention.totalCustomers.toLocaleString()} customers`}
                icon={Repeat}
                tile="teal"
              />
            </StatGrid>
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              <Card title="New bookings by day">
                <DayColumns
                  label="New bookings by day"
                  points={counts(d.newBookings)}
                  emptyText="No new bookings in this range."
                />
              </Card>
              <Card title="New users by day">
                <DayColumns
                  label="New users by day"
                  points={counts(d.newUsers)}
                  emptyText="No new users in this range."
                />
              </Card>
              <Card title="New organizers by day">
                <DayColumns
                  label="New organizers by day"
                  points={counts(d.newOrganizers)}
                  emptyText="No new organizers in this range."
                />
              </Card>
            </div>
          </div>
        );
      }}
    </Section>
  );
}

function PaymentHealthSection({ range }: { range: PerformanceReportRange }) {
  const query = useQuery({
    queryKey: ['admin', 'reports', 'payment-health', range],
    queryFn: () => api.admin.reports.paymentHealth(range),
  });
  return (
    <Section query={query} isEmpty={(d) => d.providers.length === 0}>
      {(d) => (
        <div className="space-y-5">
          <StatGrid cols={3}>
            <StatCard
              label="Overall success rate"
              value={d.overallSuccessRate === null ? 'Not enough data' : `${d.overallSuccessRate}%`}
              icon={Activity}
              tile="teal"
              tone={
                d.overallSuccessRate !== null && d.overallSuccessRate >= 95
                  ? 'success'
                  : d.overallSuccessRate !== null && d.overallSuccessRate < 85
                    ? 'warning'
                    : 'neutral'
              }
              hint="Paid against provider failures. Checkouts nobody paid are not in the rate."
            />
            {d.outcomes && (
              <StatCard
                label="Checkouts not paid"
                value={(
                  d.outcomes.CHECKOUT_ABANDONED + d.outcomes.CHECKOUT_CANCELLED
                ).toLocaleString()}
                icon={Activity}
                tile="amber"
                hint={`${d.outcomes.CHECKOUT_ABANDONED.toLocaleString()} abandoned, ${d.outcomes.CHECKOUT_CANCELLED.toLocaleString()} cancelled by buyer`}
              />
            )}
            {d.outcomes && (
              <StatCard
                label="Awaiting reconciliation"
                value={d.outcomes.AWAITING_RECONCILIATION.toLocaleString()}
                icon={Activity}
                tile="blue"
                tone={d.outcomes.AWAITING_RECONCILIATION > 0 ? 'warning' : 'neutral'}
                hint={`${d.outcomes.LATE_CAPTURE_REFUNDED.toLocaleString()} paid late, refunded`}
              />
            )}
          </StatGrid>
          <Card title="By provider">
            <ul className="divide-y divide-border text-brand-ui">
              {d.providers.map((p) => (
                <li
                  key={p.provider}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3"
                >
                  <span className="font-medium text-text-primary">{p.provider}</span>
                  <span className="flex flex-wrap items-center gap-2 tabular-nums">
                    <span className="text-text-secondary">
                      {p.successRate === null ? 'No rate yet' : `${p.successRate}% succeeded`}
                    </span>
                    <StatusPill tone="success" size="sm">
                      {p.succeeded.toLocaleString()} paid
                    </StatusPill>
                    <StatusPill tone={p.failed > 0 ? 'error' : 'neutral'} size="sm">
                      {p.failed.toLocaleString()} payment failed
                    </StatusPill>
                    {p.pending > 0 && (
                      <StatusPill tone="info" size="sm">
                        {p.pending.toLocaleString()} pending
                      </StatusPill>
                    )}
                    {/* Not failures (ADR-055): shown beside the rate, never inside it. */}
                    {(p.abandoned ?? 0) + (p.cancelled ?? 0) > 0 && (
                      <StatusPill tone="neutral" size="sm">
                        {((p.abandoned ?? 0) + (p.cancelled ?? 0)).toLocaleString()} not paid
                        (abandoned or cancelled)
                      </StatusPill>
                    )}
                    {(p.lateRefunded ?? 0) > 0 && (
                      <StatusPill tone="neutral" size="sm">
                        {(p.lateRefunded ?? 0).toLocaleString()} paid late, refunded
                      </StatusPill>
                    )}
                    {(p.awaitingReconciliation ?? 0) > 0 && (
                      <StatusPill tone="warning" size="sm">
                        {(p.awaitingReconciliation ?? 0).toLocaleString()} awaiting reconciliation
                      </StatusPill>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}
    </Section>
  );
}

// ─────────────────────────── Page ───────────────────────────

const TABS_ID = 'business-reports';

/*
  Events an admin flagged as platform tests sold real tickets, so the money-owed tab group always
  counts them. The sales and platform-health reports can leave them out on request, to read how
  the business is doing. Off by default: the numbers do not change unless somebody chooses.
*/
const PERFORMANCE_GROUPS: ReadonlySet<string> = new Set(['Sales', 'Platform health']);

export default function AdminReports() {
  const [tab, setTab] = useState<TabKey>('by-market');
  const [preset, setPreset] = useState<Preset>('30');
  const [draftFrom, setDraftFrom] = useState(isoDaysAgo(30));
  const [draftTo, setDraftTo] = useState(TODAY);
  const [range, setRange] = useState<ReportRange>({ from: isoDaysAgo(30), to: TODAY });

  const [leaveOutTests, setLeaveOutTests] = useState(false);

  const rangeApplies = tab !== 'settlement';
  const current = TABS.find((t) => t.key === tab)!;
  const performance = PERFORMANCE_GROUPS.has(current.group);
  const performanceRange: PerformanceReportRange = leaveOutTests
    ? { ...range, excludeTestEvents: true }
    : range;

  const choosePreset = (next: Preset) => {
    setPreset(next);
    if (next === 'custom') return;
    const from = isoDaysAgo(Number(next));
    setDraftFrom(from);
    setDraftTo(TODAY);
    setRange({ from, to: TODAY });
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Business reports"
        description="Read-only operations reporting across the marketplace. Every amount stays in its own currency."
      />

      <Tabs
        id={TABS_ID}
        label="Report sections"
        tabs={TABS.map((t) => ({ value: t.key, label: t.label }))}
        value={tab}
        onChange={setTab}
      />

      <TabPanel tabsId={TABS_ID} value={tab} selected={tab} className="space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-brand-eyebrow uppercase text-text-muted">{current.group}</p>
            <h2 className="font-brand-display text-brand-d3 text-text-primary">{current.label}</h2>
          </div>
          {rangeApplies ? (
            <SegmentedControl
              label="Date range, counting back from today"
              options={PRESETS.map((p) => ({ value: p.value, label: p.label }))}
              value={preset}
              onChange={choosePreset}
            />
          ) : (
            <p className="text-brand-meta text-text-muted">
              Settlement is a position today, so it has no date range.
            </p>
          )}
        </div>

        {performance && (
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-brand-ui text-text-secondary">
              <input
                type="checkbox"
                checked={leaveOutTests}
                onChange={(e) => setLeaveOutTests(e.target.checked)}
              />
              Leave out test events
            </label>
            {leaveOutTests ? <StatusPill tone="warning">Test events left out</StatusPill> : null}
          </div>
        )}
        {performance && leaveOutTests && (
          <p className="text-brand-meta text-text-muted">
            Bookings and money of events marked as platform tests are not in these figures.
            Settlement, refunds, fees, tax and payouts still count them.
          </p>
        )}

        {rangeApplies && preset === 'custom' && (
          <Card>
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                setRange({ from: draftFrom, to: draftTo });
              }}
            >
              <Input
                id="from"
                label="From"
                type="date"
                value={draftFrom}
                max={draftTo}
                onChange={(e) => setDraftFrom(e.target.value)}
                className="w-auto"
              />
              <Input
                id="to"
                label="To"
                type="date"
                value={draftTo}
                min={draftFrom}
                max={TODAY}
                onChange={(e) => setDraftTo(e.target.value)}
                className="w-auto"
              />
              <Button type="submit" variant="outline">
                Apply range
              </Button>
            </form>
          </Card>
        )}

        {tab === 'by-market' && <ByMarketSection range={performanceRange} />}
        {tab === 'daily-revenue' && <DailyRevenueSection range={performanceRange} />}
        {tab === 'organizer-revenue' && <OrganizerRevenueSection range={performanceRange} />}
        {tab === 'settlement' && <SettlementSection />}
        {tab === 'refunds' && <RefundsSection range={range} />}
        {tab === 'platform-fees' && <PlatformFeesSection range={range} />}
        {tab === 'tax' && <TaxSection range={range} />}
        {tab === 'top-experiences' && <TopExperiencesSection range={performanceRange} />}
        {tab === 'growth' && <GrowthSection range={performanceRange} />}
        {tab === 'payment-health' && <PaymentHealthSection range={performanceRange} />}
      </TabPanel>
    </div>
  );
}
