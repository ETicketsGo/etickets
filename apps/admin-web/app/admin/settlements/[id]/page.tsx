'use client';

/*
  ── ONE EVENT'S MONEY, ON ITS OWN PAGE ───────────────────────────────────────────────────
  This replaces a 440px dialog with a nested scrollbar that showed "Platform fees" beside
  "Payable 0 / Held" and a list of payment ids. Staff read the buyer-paid fee as a deduction from
  the organizer and "Payable 0" as nothing owed, on the first live event.

  The page answers, in order: where is the money and why (the status explanation), how far along
  is it (the lifecycle), what did buyers pay versus what does the organizer earn (two separate
  sections - buyer-paid fees are never presented as organizer deductions), how much has actually
  been paid, and which bookings it is made of (by reference, searchable, exportable).

  No figure is computed here beyond subtraction for display: each comes from the API (the
  settlement's stored totals, the bookings' own columns, the payout ledger). Where the stored
  total and the bookings disagree, the page says so instead of picking one.
*/
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMemo, useState } from 'react';
import { Download, ExternalLink } from 'lucide-react';
import {
  api,
  Button,
  ButtonLink,
  Card,
  DataTable,
  Dialog,
  EmptyState,
  Input,
  ErrorState,
  PageHeader,
  Pagination,
  SearchInput,
  Select,
  Skeleton,
  Textarea,
  errorMessage,
  money,
  money as formatMoney,
  moneyFractionDigits,
  recordedAt,
  useToast,
  type Column,
  type EventPayoutHold,
  type SettlementDetail,
  type SettlementPayment,
} from '@eticketsgo/web-kit';
import { MoneyStatusPill } from '@/components/money-status';
import { RecordHistory } from '@/components/record-history';
import { ExplanationPanel, FinanceTimeline, MoneySection } from '@/components/finance-ui';
import {
  effectiveTerms,
  explainSettlement,
  ledgerPosition,
  organizerEarningsMinor,
  settlementTimeline,
} from '@/lib/finance-explain';
import { moneyStatusLabel } from '@/lib/money-status';
import { useHolds } from '@/lib/capabilities';
import { downloadCsv, minorAsDecimal, toCsv } from '@/lib/csv';

const PAGE_SIZE = 20;
type SortKey = 'date-desc' | 'date-asc' | 'net-desc' | 'net-asc' | 'reference';

export default function SettlementDetailPage() {
  const { id } = useParams<{ id: string }>();
  const isNotFound = (e: unknown) => (e as { code?: string } | null)?.code === 'NOT_FOUND';
  const q = useQuery({
    queryKey: ['admin', 'settlement', id],
    queryFn: () => api.admin.settlements.get(id),
    retry: (count, e) => !isNotFound(e) && count < 2,
  });
  const terms = useQuery({
    queryKey: ['admin', 'payout-settings'],
    queryFn: () => api.admin.payoutSettings(),
  });

  if (q.isError && !isNotFound(q.error))
    return (
      <ErrorState
        message="We couldn't load this settlement. Please try again."
        onRetry={() => q.refetch()}
      />
    );
  if (q.isLoading) return <Skeleton className="h-64 w-full" />;
  if (!q.data)
    return (
      <EmptyState
        title="Settlement not found"
        hint="Check the link, or find it in the settlements list."
        action={<ButtonLink href="/admin/settlements">Back to settlements</ButtonLink>}
      />
    );

  return (
    <SettlementView detail={q.data} terms={effectiveTerms(terms.data, q.data.organizationId)} />
  );
}

function SettlementView({
  detail,
  terms,
}: {
  detail: SettlementDetail;
  terms: { holdDays: number | null; autoGenerate: boolean | null };
}) {
  const now = new Date();
  const cur = detail.currency;
  const b0 = detail.breakdown;
  // One decimal shape for every figure on the page, so "₹5,535" never sits above "₹110.70".
  const digits = moneyFractionDigits(
    [
      detail.grossSalesMinor,
      detail.refundsMinor,
      detail.platformFeesMinor,
      detail.transferredMinor,
      ...(b0 ? Object.values(b0) : []),
      ...detail.payments.flatMap((p) => [
        p.amountMinor,
        p.organizerNetMinor,
        p.booking?.customerFeeMinor ?? 0,
      ]),
      ...(detail.ledgerPayouts ?? []).map((p) => p.netMinor),
    ],
    cur,
  );
  const m = (minor: number) => money(minor, cur, undefined, digits);
  const explanation = explainSettlement(detail, { ...terms, now, fmt: recordedAt });
  const steps = settlementTimeline(detail, { holdDays: terms.holdDays, now, fmt: recordedAt });
  const b = detail.breakdown;
  const earned = organizerEarningsMinor(detail);
  const ledger = ledgerPosition(detail);
  const automatic = detail.automaticTransfers?.enabled ?? false;
  const notYetPaid = Math.max(
    0,
    earned - ledger.paidMinor - ledger.openMinor - detail.transferredMinor,
  );
  // The stored total and the bookings it is made of should agree. If not, say so - never pick one.
  const disagrees = b !== undefined && b.organizerNetMinor !== detail.grossSalesMinor;
  const title = detail.event?.title ?? 'Event';

  return (
    <div className="space-y-6">
      <PageHeader
        title={title}
        description={`${detail.organization?.name ?? 'Organizer'} · event earnings in ${cur.toUpperCase()}`}
        breadcrumbs={[{ label: 'Settlements', href: '/admin/settlements' }, { label: title }]}
        meta={<MoneyStatusPill entity="settlement" status={detail.status} />}
      />

      <ExplanationPanel explanation={explanation}>
        {!automatic && detail.automaticTransfers?.reason ? (
          <p className="text-caption text-text-primary" data-testid="automatic-transfers-off">
            Automatic transfers: off. {detail.automaticTransfers.reason}
          </p>
        ) : null}
      </ExplanationPanel>

      <Card title="Where it is">
        <FinanceTimeline steps={steps} label="Settlement progress" />
      </Card>

      <EventHoldCard eventId={detail.eventId} />

      <div className="grid gap-4 lg:grid-cols-3">
        <MoneySection
          title="What buyers paid"
          description="Collected at checkout. Buyer-paid fees are not the organizer's money and are not taken from it."
          testId="money-buyers"
          lines={
            b
              ? [
                  {
                    label: `Ticket sales (${b.ticketCount} ticket${b.ticketCount === 1 ? '' : 's'})`,
                    value: m(b.ticketSalesMinor),
                  },
                  ...(b.discountMinor
                    ? [{ label: 'Discounts', value: `− ${m(b.discountMinor)}` }]
                    : []),
                  {
                    label: 'Fees paid by buyers',
                    value: m(b.customerFeesMinor),
                    note: 'Booking and payment processing fees added on top of the ticket price. Kept by the platform.',
                  },
                  ...(b.taxMinor ? [{ label: 'Tax added', value: m(b.taxMinor) }] : []),
                  { label: 'Total collected', value: m(b.collectedMinor), strong: true },
                  ...(b.refundedToBuyersMinor
                    ? [
                        {
                          label: 'Refunded to buyers',
                          value: `− ${m(b.refundedToBuyersMinor)}`,
                          note: 'Fees included, where they were returned.',
                        },
                      ]
                    : []),
                ]
              : [
                  {
                    label: 'Platform fees (all, whoever paid them)',
                    value: m(detail.platformFeesMinor),
                  },
                ]
          }
        />
        <MoneySection
          title="Organizer earnings"
          description="What the organizer is owed for this event."
          testId="money-organizer"
          lines={[
            ...(b
              ? [
                  { label: 'Ticket sales', value: m(b.ticketSalesMinor) },
                  ...(b.discountMinor
                    ? [{ label: 'Discounts', value: `− ${m(b.discountMinor)}` }]
                    : []),
                  {
                    label: 'Fees paid by the organizer',
                    value: b.organizerFeesMinor ? `− ${m(b.organizerFeesMinor)}` : m(0),
                    note: b.organizerFeesMinor
                      ? 'This event absorbs its fees, so they come off the organizer’s share.'
                      : 'None: buyers paid the fees on this event.',
                  },
                ]
              : []),
            { label: 'Organizer share of sales', value: m(detail.grossSalesMinor) },
            {
              label: 'Refunds (organizer share)',
              value: detail.refundsMinor ? `− ${m(detail.refundsMinor)}` : m(0),
            },
            {
              label: 'Disputes',
              value: detail.disputesMinor ? `− ${m(detail.disputesMinor)}` : m(0),
            },
            { label: 'Net organizer earnings', value: m(earned), strong: true },
          ]}
        />
        <MoneySection
          title="Payout position"
          description={
            automatic
              ? 'Paid by provider transfer, or by bank transfer from Payouts.'
              : 'Organizers are paid by bank transfer from Payouts.'
          }
          testId="money-position"
          lines={[
            { label: 'Paid by bank transfer', value: m(ledger.paidMinor) },
            { label: 'Payout raised, not yet paid', value: m(ledger.openMinor) },
            ...(automatic || detail.transferredMinor
              ? [{ label: 'Transferred by provider', value: m(detail.transferredMinor) }]
              : []),
            ...(automatic && detail.reserveMinor
              ? [
                  {
                    label: 'Reserve withheld',
                    value: m(detail.reserveMinor),
                    note: 'Held back from a provider transfer.',
                  },
                ]
              : []),
            { label: 'Not yet paid out', value: m(notYetPaid), strong: true },
          ]}
        />
      </div>

      {disagrees && b ? (
        <p
          role="alert"
          className="rounded-md border border-status-error/30 bg-tint-error px-4 py-3 text-sm text-status-error"
        >
          The settlement&rsquo;s stored organizer share ({m(detail.grossSalesMinor)}) does not match
          the bookings it lists ({m(b.organizerNetMinor)}). Check this event in Finance
          reconciliation before paying it.
        </p>
      ) : null}

      <LedgerPayouts detail={detail} />

      <BookingsTable detail={detail} />

      <SettlementActions detail={detail} />

      <RecordHistory subjects={[`Settlement:${detail.id}`]} title="History" />

      <Card title="Technical details">
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
          {[
            ['Provider', detail.provider ?? '—'],
            ['Settlement id', detail.id],
            ['Created', recordedAt(detail.createdAt)],
            ['Released', detail.releasedAt ? recordedAt(detail.releasedAt) : '—'],
            ['Provider transfer', detail.providerTransferId ?? '—'],
            ['Connected account', detail.connectedAccountId ?? 'None'],
            ['Stored payable (provider transfer)', m(detail.payableMinor)],
          ].map(([k, v]) => (
            <div key={k} className="min-w-0">
              <dt className="text-caption text-text-muted">{k}</dt>
              <dd className="break-words font-mono text-caption text-text-primary [overflow-wrap:anywhere]">
                {v}
              </dd>
            </div>
          ))}
        </dl>
        <p className="mt-3 text-caption text-text-muted">
          &ldquo;Stored payable&rdquo; is written only when a provider transfer is released, so it
          is 0 until then. It is not what the organizer is owed; that is Net organizer earnings
          above.
        </p>
      </Card>
    </div>
  );
}

function LedgerPayouts({ detail }: { detail: SettlementDetail }) {
  const rows = detail.ledgerPayouts ?? [];
  return (
    <Card
      title="Bank-transfer payouts for this event"
      action={
        <ButtonLink href="/admin/payouts" variant="outline" size="sm">
          All payouts
        </ButtonLink>
      }
    >
      {rows.length === 0 ? (
        <p className="text-sm text-text-muted">
          None yet. A payout appears here once the organizer generates a settlement after the
          holding period (or the settlement run raises it automatically).
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {rows.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
              <div className="min-w-0">
                <p className="text-sm font-medium text-text-primary">
                  {money(p.allocatedToEventMinor ?? p.netMinor, p.currency)}
                  {p.allocatedToEventMinor !== null && p.allocatedToEventMinor !== p.netMinor ? (
                    <span className="text-caption font-normal text-text-muted">
                      {' '}
                      of a {money(p.netMinor, p.currency)} payout
                    </span>
                  ) : null}
                </p>
                <p className="text-caption text-text-muted">
                  Raised {recordedAt(p.createdAt)}
                  {p.paidAt ? ` · paid ${recordedAt(p.paidAt)}` : ''}
                  {p.paidReference ? ` · bank reference ${p.paidReference}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <MoneyStatusPill entity="payout" status={p.status} />
                <ButtonLink
                  href={`/admin/payouts/${p.id}`}
                  variant="ghost"
                  size="sm"
                  icon={ExternalLink}
                >
                  Open
                </ButtonLink>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function BookingsTable({ detail }: { detail: SettlementDetail }) {
  const cur = detail.currency;
  const digits = moneyFractionDigits(
    detail.payments.flatMap((p) => [
      p.organizerNetMinor,
      p.refundedMinor,
      p.booking?.subtotalMinor ?? 0,
      p.booking?.customerFeeMinor ?? 0,
      p.booking?.organizerFeeMinor ?? 0,
    ]),
    cur,
  );
  const money = (minor: number, c: string) => formatMoney(minor, c, undefined, digits);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [sort, setSort] = useState<SortKey>('date-desc');
  const [page, setPage] = useState(1);

  const statuses = useMemo(
    () => [...new Set(detail.payments.map((p) => p.status))].sort(),
    [detail.payments],
  );
  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const filtered = detail.payments.filter(
      (p) =>
        (!status || p.status === status) &&
        (!needle ||
          (p.booking?.reference ?? '').toLowerCase().includes(needle) ||
          (p.providerRef ?? '').toLowerCase().includes(needle)),
    );
    const at = (p: SettlementPayment) => p.paidAt ?? p.booking?.confirmedAt ?? '';
    const sorted = [...filtered].sort((a, b) => {
      switch (sort) {
        case 'date-asc':
          return at(a).localeCompare(at(b));
        case 'net-desc':
          return b.organizerNetMinor - a.organizerNetMinor;
        case 'net-asc':
          return a.organizerNetMinor - b.organizerNetMinor;
        case 'reference':
          return (a.booking?.reference ?? '~').localeCompare(b.booking?.reference ?? '~');
        default:
          return at(b).localeCompare(at(a));
      }
    });
    return sorted;
  }, [detail.payments, search, status, sort]);
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const shown = rows.slice(
    (Math.min(page, totalPages) - 1) * PAGE_SIZE,
    Math.min(page, totalPages) * PAGE_SIZE,
  );

  const exportCsv = () => {
    const csv = toCsv(
      [
        'Booking reference',
        'Paid at (UTC)',
        'Tickets',
        `Ticket amount (${cur.toUpperCase()})`,
        'Discount',
        'Fees paid by buyer',
        'Fees paid by organizer',
        'Refunded to buyer',
        'Organizer share (before refunds)',
        'Payment status',
        'Provider payment reference',
      ],
      rows.map((p) => [
        p.booking?.reference ?? '',
        p.paidAt ?? '',
        p.booking?.ticketCount ?? '',
        minorAsDecimal(p.booking?.subtotalMinor ?? 0),
        minorAsDecimal(p.booking?.discountMinor ?? 0),
        minorAsDecimal(p.booking?.customerFeeMinor ?? 0),
        minorAsDecimal(p.booking?.organizerFeeMinor ?? 0),
        minorAsDecimal(p.refundedMinor),
        minorAsDecimal(p.organizerNetMinor),
        moneyStatusLabel('payment', p.status),
        p.providerRef ?? '',
      ]),
    );
    const slug = (detail.event?.title ?? 'event')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 40);
    downloadCsv(`settlement-${slug}-${detail.id.slice(-6)}.csv`, csv);
  };

  /*
    Six columns, not eight. With a separate Tickets and Payment column the table was wider than
    the card on a laptop: booking references broke one segment per line and the payment status
    was clipped. The booking cell carries its reference (never wrapped), date, tickets and the
    provider's payment id; the payment status sits beside the money it describes.
  */
  const columns: Column<SettlementPayment>[] = [
    {
      key: 'booking',
      header: 'Booking',
      className: 'min-w-[13rem]',
      render: (p) => (
        <div className="min-w-0 space-y-0.5">
          {p.booking ? (
            <Link
              href={`/admin/bookings/${p.booking.id}`}
              className="whitespace-nowrap font-medium text-action-primary hover:underline"
            >
              {p.booking.reference ?? 'No reference'}
            </Link>
          ) : (
            <span className="text-text-muted">No booking</span>
          )}
          <p className="text-caption text-text-muted">
            {p.paidAt ? recordedAt(p.paidAt) : '—'}
            {p.booking
              ? ` · ${p.booking.ticketCount} ticket${p.booking.ticketCount === 1 ? '' : 's'}`
              : ''}
          </p>
          {p.providerRef ? (
            <p className="font-mono text-[0.6875rem] text-text-muted [overflow-wrap:anywhere]">
              {p.providerRef}
            </p>
          ) : null}
        </div>
      ),
    },
    {
      key: 'ticket',
      header: 'Ticket amount',
      className: 'whitespace-nowrap tabular-nums',
      render: (p) => money(p.booking?.subtotalMinor ?? 0, cur),
    },
    {
      key: 'buyerFee',
      header: 'Buyer-paid fees',
      className: 'whitespace-nowrap tabular-nums text-text-secondary',
      render: (p) => money(p.booking?.customerFeeMinor ?? 0, cur),
    },
    {
      key: 'orgFee',
      header: 'Organizer deductions',
      className: 'whitespace-nowrap tabular-nums',
      render: (p) => {
        const d = (p.booking?.organizerFeeMinor ?? 0) + (p.booking?.discountMinor ?? 0);
        return d ? `− ${money(d, cur)}` : money(0, cur);
      },
    },
    {
      key: 'net',
      // Before refunds: refunds come off the event's earnings above, at the organizer's share.
      header: 'Organizer share',
      className: 'whitespace-nowrap tabular-nums font-semibold',
      render: (p) => money(p.organizerNetMinor, cur),
    },
    {
      key: 'status',
      header: 'Payment',
      render: (p) => (
        <div className="space-y-0.5 whitespace-nowrap">
          <MoneyStatusPill entity="payment" status={p.status} size="sm" />
          {p.refundedMinor ? (
            <p className="text-caption tabular-nums text-text-secondary">
              Refunded {money(p.refundedMinor, cur)}
            </p>
          ) : null}
        </div>
      ),
    },
  ];

  return (
    <Card
      title={`Bookings (${detail.payments.length})`}
      action={
        <Button variant="outline" size="sm" onClick={exportCsv} disabled={rows.length === 0}>
          <Download className="h-4 w-4" /> Export CSV
        </Button>
      }
    >
      <p className="mb-3 text-caption text-text-muted">
        Organizer share is the ticket amount less discounts and organizer-paid fees, before refunds.
        Buyer-paid fees are shown for reference and are not deducted. Refunds come off the earnings
        above at the organizer&rsquo;s share.
      </p>
      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_15rem_13rem]">
        <SearchInput
          value={search}
          onChange={(v) => {
            setSearch(v);
            setPage(1);
          }}
          placeholder="Search booking or provider reference…"
        />
        <Select
          aria-label="Payment status"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            setPage(1);
          }}
        >
          <option value="">Every payment status</option>
          {statuses.map((s) => (
            <option key={s} value={s}>
              {moneyStatusLabel('payment', s)}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Sort bookings"
          value={sort}
          onChange={(e) => setSort(e.target.value as SortKey)}
        >
          <option value="date-desc">Newest first</option>
          <option value="date-asc">Oldest first</option>
          <option value="net-desc">Largest net first</option>
          <option value="net-asc">Smallest net first</option>
          <option value="reference">By booking reference</option>
        </Select>
      </div>
      <DataTable
        caption="Bookings in this settlement"
        density="compact"
        mobile="cards"
        columns={columns}
        rows={shown}
        rowKey={(p) => p.id}
        empty={<EmptyState title="No bookings match" hint="Clear the search or status filter." />}
      />
      {totalPages > 1 && (
        <div className="mt-4">
          <Pagination
            page={Math.min(page, totalPages)}
            totalPages={totalPages}
            onChange={setPage}
          />
        </div>
      )}
    </Card>
  );
}

type PendingAction = 'release' | 'block' | null;

/*
  Actions this settlement allows, for this viewer, and nothing else. Approve and release move
  money, so they appear only when a release could actually transfer (automatic transfers on) and
  the viewer holds Payout execute; the API re-checks both, and the two-person rule. Block is the
  destructive one, separated, and needs a reason.
*/
function SettlementActions({ detail }: { detail: SettlementDetail }) {
  const qc = useQueryClient();
  const toast = useToast();
  const mayExecute = useHolds('PAYOUT_EXECUTE');
  const [action, setAction] = useState<PendingAction>(null);
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const automatic = detail.automaticTransfers?.enabled ?? false;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['admin', 'settlements'] });
    void qc.invalidateQueries({ queryKey: ['admin', 'settlement', detail.id] });
  };
  const close = () => {
    setAction(null);
    setNote('');
    setReason('');
  };
  const approve = useMutation({
    mutationFn: () => api.admin.settlements.approve(detail.id),
    onSuccess: () => {
      toast.push('Settlement approved. A different staff member releases it.', 'success');
      refresh();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });
  const release = useMutation({
    mutationFn: () => api.admin.settlements.release(detail.id, note.trim() || undefined),
    onSuccess: () => {
      toast.push('Settlement released for transfer.', 'success');
      close();
      refresh();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });
  const block = useMutation({
    mutationFn: () => api.admin.settlements.block(detail.id, reason.trim()),
    onSuccess: () => {
      toast.push('Settlement blocked.', 'success');
      close();
      refresh();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const canApprove = automatic && mayExecute && detail.status === 'ELIGIBLE';
  const canRelease = automatic && mayExecute && detail.status === 'APPROVED';
  const canBlock = ['PENDING', 'HELD', 'ELIGIBLE', 'APPROVED'].includes(detail.status);
  if (!canApprove && !canRelease && !canBlock) return null;

  return (
    <Card title="Actions">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-2 text-sm text-text-secondary">
          {automatic ? (
            canApprove || canRelease ? (
              <div className="flex flex-wrap gap-2">
                {canApprove && (
                  <Button onClick={() => approve.mutate()} loading={approve.isPending}>
                    Approve for transfer
                  </Button>
                )}
                {canRelease && (
                  <Button onClick={() => setAction('release')}>Release transfer…</Button>
                )}
              </div>
            ) : (
              <p>Nothing to approve or release at this stage.</p>
            )
          ) : (
            <p className="max-w-prose" data-testid="no-transfer-actions">
              No transfer actions: automatic transfers are off. Pay this organizer from{' '}
              <Link
                href="/admin/payouts"
                className="font-medium text-action-primary hover:underline"
              >
                Payouts
              </Link>{' '}
              once a payout is raised.
            </p>
          )}
        </div>
        {canBlock && (
          <div className="shrink-0 border-t border-border pt-4 sm:border-l sm:border-t-0 sm:pl-4 sm:pt-0">
            <Button variant="danger" onClick={() => setAction('block')}>
              Block settlement…
            </Button>
            <p className="mt-1 max-w-xs text-caption text-text-muted">
              Stops automatic transfers. Does not stop a bank-transfer payout.
            </p>
          </div>
        )}
      </div>

      <Dialog
        open={action === 'release'}
        onClose={close}
        title="Release this transfer?"
        footer={
          <>
            <Button variant="secondary" onClick={close} disabled={release.isPending}>
              Cancel
            </Button>
            <Button loading={release.isPending} onClick={() => release.mutate()}>
              Release
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-text-secondary">
            This asks the payment provider to send the organizer&rsquo;s earnings to their connected
            account. The amount is recomputed at release from earnings, refunds, disputes and any
            reserve.
          </p>
          <Textarea
            label="Note (optional)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
          />
        </div>
      </Dialog>

      <Dialog
        open={action === 'block'}
        onClose={close}
        title="Block this settlement?"
        footer={
          <>
            <Button variant="secondary" onClick={close} disabled={block.isPending}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={block.isPending}
              disabled={!reason.trim()}
              onClick={() => block.mutate()}
            >
              Block settlement
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-text-secondary">
            Blocking stops any automatic transfer of this event&rsquo;s earnings. It does not stop a
            bank-transfer payout from Payouts. The reason is recorded in the audit log.
          </p>
          <Textarea
            label="Reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={3}
            required
            placeholder="Why is this settlement being blocked?"
          />
        </div>
      </Dialog>
    </Card>
  );
}

/*
  ── THIS EVENT'S HOLDING PERIOD ─────────────────────────────────────────────────────────
  When the event's money may be settled, and why. An admin may give the event its own holding
  period (0-30 days) with a reason; below the platform's it is an early release, which only a
  super admin may make, under a fresh second factor. It changes WHEN the money may be settled -
  never bank verification, event completion, disputes or duplicate protection - and a payout
  holding early-released money is recorded paid only once the provider has settled it.
*/
function EventHoldCard({ eventId }: { eventId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState('');
  const [why, setWhy] = useState('');
  const q = useQuery({
    queryKey: ['admin', 'event-hold', eventId],
    queryFn: () => api.admin.eventHold(eventId),
  });
  const save = useMutation({
    mutationFn: () =>
      api.admin.setEventHold(eventId, days.trim() === '' ? null : Number(days), why.trim()),
    onSuccess: (r: EventPayoutHold) => {
      toast.push(
        r.earlyRelease
          ? `Early release recorded: ${r.holdDays} ${r.holdDays === 1 ? 'day' : 'days'} after the show.`
          : 'Holding period saved.',
        'success',
      );
      setOpen(false);
      setWhy('');
      void qc.invalidateQueries({ queryKey: ['admin', 'event-hold', eventId] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });
  const h = q.data;
  const typed = days.trim() === '' ? null : Number(days);
  const early = h != null && typed != null && typed < h.platformHoldDays;
  const valid =
    why.trim().length >= 10 &&
    (typed === null || (Number.isInteger(typed) && typed >= 0 && typed <= 30));
  return (
    <Card
      title="Holding period"
      action={
        h ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setDays(h.source === 'event' ? String(h.holdDays) : '');
              setOpen(true);
            }}
          >
            Change…
          </Button>
        ) : undefined
      }
    >
      {q.isLoading ? (
        <Skeleton className="h-12 w-full" />
      ) : q.isError || !h ? (
        <p className="text-sm text-text-muted">The holding period could not be loaded.</p>
      ) : (
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2" data-testid="event-hold">
          <div>
            <dt className="text-caption text-text-muted">Hold</dt>
            <dd className="text-text-primary">
              {h.holdDays} {h.holdDays === 1 ? 'day' : 'days'} after the last show{' '}
              <span className="text-text-muted">
                {h.source === 'event'
                  ? '(set for this event)'
                  : `(organizer terms; platform ${h.platformHoldDays})`}
              </span>
            </dd>
          </div>
          <div>
            <dt className="text-caption text-text-muted">Payable from</dt>
            <dd className="text-text-primary">
              {h.payableFrom ? recordedAt(h.payableFrom) : 'When the last show has a date'}
            </dd>
          </div>
          {h.source === 'event' && h.reason ? (
            <div className="sm:col-span-2">
              <dt className="text-caption text-text-muted">
                {h.earlyRelease ? 'Early release reason' : 'Reason'}
                {h.setAt ? `, ${recordedAt(h.setAt)}` : ''}
              </dt>
              <dd className="text-text-primary">{h.reason}</dd>
            </div>
          ) : null}
        </dl>
      )}
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Change this event's holding period"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={save.isPending}>
              Cancel
            </Button>
            <Button loading={save.isPending} disabled={!valid} onClick={() => save.mutate()}>
              {early ? 'Approve early release' : 'Save'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Input
            label="Hold for (days after the last show)"
            type="number"
            min={0}
            max={30}
            value={days}
            placeholder="Use the organizer's terms"
            hint="0 to 30 days. Leave empty to use the organizer's terms."
            onChange={(e) => setDays(e.target.value)}
          />
          {early ? (
            <p className="text-sm text-status-warning" data-testid="early-release-warning">
              Shorter than the platform&rsquo;s {h?.platformHoldDays}-day hold: this is an early
              release. Super admin only, with your authenticator. It does not skip bank
              verification, open disputes or duplicate checks, and the payout is recorded paid only
              after the payment provider has settled the money.
            </p>
          ) : null}
          <Textarea
            label="Reason"
            value={why}
            onChange={(e) => setWhy(e.target.value)}
            rows={3}
            required
            placeholder="Why is this event's holding period changing? Kept in the audit log."
          />
        </div>
      </Dialog>
    </Card>
  );
}
