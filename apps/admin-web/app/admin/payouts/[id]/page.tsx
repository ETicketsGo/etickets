'use client';

/*
  ── ONE PAYOUT, ON ITS OWN PAGE ──────────────────────────────────────────────────────────
  A payout was a row in a list: organizer, net, gross, status and a "Mark paid" button. Before
  sending a bank transfer, the person paying could not see what it was made of, where it was
  going or what had already happened to it.

  This page shows, in order: whether it can be paid and why not (the same hold the list shows,
  from the same API rule), its lifecycle, the money (what the organizer is owed, and buyer-paid
  fees reported separately - never as deductions), where it goes (masked; revealing the number is
  its own audited step under Bank accounts), each booking it settles by reference, and its
  history. Recording it is the same dialog as the list, with the same checks.
*/
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import {
  api,
  Badge,
  Button,
  ButtonLink,
  Card,
  DataTable,
  EmptyState,
  ErrorState,
  PageHeader,
  Pagination,
  SearchInput,
  Skeleton,
  money,
  money as formatMoney,
  moneyFractionDigits,
  recordedAt,
  type Column,
  type PayoutDetail,
} from '@eticketsgo/web-kit';
import { MoneyStatusPill } from '@/components/money-status';
import { ExplanationPanel, FinanceTimeline, MoneySection } from '@/components/finance-ui';
import { FailPayoutDialog, MarkPaidDialog, destinationWords } from '@/components/payout-dialogs';
import { Blockers, RevealBankDetails, Step, Steps } from '@/components/pay-steps';
import { ExternalPaymentCard } from '@/components/external-payout';
import { explainPayout, payoutTimeline } from '@/lib/finance-explain';
import { missingDutyNote, useHolds } from '@/lib/capabilities';
import { payoutRowAction } from '@/lib/payout-row-action';
import { downloadCsv, minorAsDecimal, toCsv } from '@/lib/csv';

const PAGE_SIZE = 20;

/** Audit actions, as a person would say them. Unknown ones keep their own name. */
const ACTION_WORDS: Record<string, string> = {
  PAYOUT_GENERATED: 'Payout raised',
  PAYOUT_PAID: 'Recorded as paid',
  PAYOUT_PAID_SOLE_OPERATOR: 'Recorded as paid (sole operator)',
  PAYOUT_FAILED: 'Recorded as failed',
};

export default function PayoutDetailPage() {
  const { id } = useParams<{ id: string }>();
  const isNotFound = (e: unknown) => (e as { code?: string } | null)?.code === 'NOT_FOUND';
  const q = useQuery({
    queryKey: ['admin', 'payout', id],
    queryFn: () => api.admin.payout(id),
    retry: (count, e) => !isNotFound(e) && count < 2,
  });
  if (q.isError && !isNotFound(q.error))
    return (
      <ErrorState
        message="We couldn't load this payout. Please try again."
        onRetry={() => q.refetch()}
      />
    );
  if (q.isLoading) return <Skeleton className="h-64 w-full" />;
  if (!q.data)
    return (
      <EmptyState
        title="Payout not found"
        hint="Check the link, or find it in the payouts list."
        action={<ButtonLink href="/admin/payouts">Back to payouts</ButtonLink>}
      />
    );
  return <PayoutView payout={q.data} />;
}

function PayoutView({ payout }: { payout: PayoutDetail }) {
  const mayExecute = useHolds('PAYOUT_EXECUTE');
  const [paying, setPaying] = useState(false);
  const [failing, setFailing] = useState(false);
  const cur = payout.currency;
  const digits = moneyFractionDigits(
    [
      payout.grossMinor,
      payout.netMinor,
      payout.refundMinor,
      payout.bookingFeeMinor + payout.paymentFeeMinor,
      ...payout.allocations.flatMap((a) => [a.discountMinor, a.organizerFeeMinor]),
    ],
    cur,
  );
  const m = (minor: number) => money(minor, cur, undefined, digits);
  const dest = payout.destination;
  const explanation = explainPayout(payout, {
    money,
    fmt: recordedAt,
    destination: dest ? `${dest.bankName} account ending ${dest.accountLast4}` : null,
  });
  const action = payoutRowAction(payout, mayExecute);
  const organizerName = payout.organization?.name ?? 'Organizer';
  const discount = payout.allocations.reduce((t, a) => t + a.discountMinor, 0);
  const organizerFees = payout.allocations.reduce((t, a) => t + a.organizerFeeMinor, 0);
  const hasAllocations = payout.allocations.length > 0;

  return (
    <div className="space-y-6">
      <PageHeader
        title={`${m(payout.netMinor)} to ${organizerName}`}
        description={
          payout.eventTitle
            ? `For ${payout.eventTitle} · raised ${recordedAt(payout.createdAt)}`
            : `All unsettled events · raised ${recordedAt(payout.createdAt)}`
        }
        breadcrumbs={[{ label: 'Payouts', href: '/admin/payouts' }, { label: organizerName }]}
        meta={
          <span className="flex items-center gap-2">
            <MoneyStatusPill entity="payout" status={payout.status} />
            {payout.soleOperator ? <Badge tone="warning">Sole operator</Badge> : null}
            {payout.origin === 'EXTERNAL' ? <Badge tone="info">Paid outside</Badge> : null}
          </span>
        }
      />

      <ExplanationPanel explanation={explanation} />

      {/* A payment made outside the console went by its own rail, not through these bank steps. */}
      {payout.origin !== 'EXTERNAL' ? (
        <Card title="Where it is">
          <FinanceTimeline steps={payoutTimeline(payout, recordedAt)} label="Payout progress" />
        </Card>
      ) : null}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <MoneySection
          title="What the organizer is owed"
          testId="payout-owed"
          lines={[
            { label: 'Ticket sales', value: m(payout.grossMinor) },
            ...(hasAllocations && discount
              ? [{ label: 'Discounts', value: `− ${m(discount)}` }]
              : []),
            ...(hasAllocations
              ? [
                  {
                    label: 'Fees paid by the organizer',
                    value: organizerFees ? `− ${m(organizerFees)}` : m(0),
                    note: organizerFees ? undefined : 'None: buyers paid the fees.',
                  },
                ]
              : []),
            {
              label: 'Refunds (organizer share)',
              value: payout.refundMinor ? `− ${m(payout.refundMinor)}` : m(0),
            },
            { label: 'Net payout', value: m(payout.netMinor), strong: true },
            {
              label: 'Fees paid by buyers (for reference)',
              value: m(payout.bookingFeeMinor + payout.paymentFeeMinor),
              note: 'Added on top of the ticket price and kept by the platform. Not deducted.',
              muted: true,
            },
          ]}
        />
        {payout.origin !== 'EXTERNAL' ? (
          <Card title="Paid into">
            {dest ? (
              <div className="space-y-3 text-brand-ui" data-testid="payout-destination">
                <dl className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-[auto_minmax(0,1fr)]">
                  <dt className="text-text-muted">Account holder</dt>
                  <dd className="text-text-primary">{dest.holderName}</dd>
                  <dt className="text-text-muted">Bank</dt>
                  <dd className="text-text-primary">{dest.bankName}</dd>
                  <dt className="text-text-muted">{cur === 'INR' ? 'IFSC' : 'Bank code'}</dt>
                  <dd className="font-mono text-text-primary">{dest.bankCode}</dd>
                  <dt className="text-text-muted">Account</dt>
                  <dd className="font-mono text-text-primary">ending {dest.accountLast4}</dd>
                </dl>
                <ul className="space-y-1 text-brand-meta">
                  <Check
                    ok={!!dest.verifiedAt}
                    yes={`Verified ${dest.verifiedAt ? recordedAt(dest.verifiedAt) : ''}${dest.verificationMethod ? ` (${dest.verificationMethod.toLowerCase().replace(/_/g, ' ')})` : ''}`}
                    no={dest.rejectedAt ? 'Rejected by staff' : 'Not verified yet'}
                  />
                  <Check
                    ok={dest.confirmedByOrganizer}
                    yes="Confirmed by the organizer (this version)"
                    no="Not confirmed by the organizer for this version"
                  />
                  <Check
                    ok={!dest.disputedAt}
                    yes="Not disputed"
                    no="Disputed by the organizer: nothing can be paid into it"
                  />
                </ul>
                <p className="text-brand-meta text-text-muted">
                  The full number is shown only when you press &ldquo;View verified bank
                  details&rdquo; in step 2 below, with a reason; every view is recorded.
                </p>
              </div>
            ) : (
              <p className="text-brand-ui text-status-warning">
                No {cur} bank account on file for this organizer.
              </p>
            )}
          </Card>
        ) : null}
      </div>

      {payout.origin === 'EXTERNAL' ? (
        <ExternalPaymentCard payout={payout} />
      ) : (
        <Card title="Pay this organizer">
          <Steps label="Paying this payout">
            <Step n={1} title="Prepare the payout" state="done">
              <p>
                Prepared {recordedAt(payout.createdAt)}: {m(payout.netMinor)} covering{' '}
                {payout.allocations.length} booking{payout.allocations.length === 1 ? '' : 's'}{' '}
                (listed below, with a statement to download). No money moved.
              </p>
            </Step>
            <Step
              n={2}
              title="Transfer the money from the platform's bank"
              state={
                payout.status === 'PAID'
                  ? 'done'
                  : payout.status === 'FAILED'
                    ? 'todo'
                    : action === 'HELD'
                      ? 'blocked'
                      : 'current'
              }
            >
              {payout.status === 'PAID' ? (
                <p>Sent.</p>
              ) : payout.status === 'FAILED' ? (
                <p>
                  This transfer failed. Its money is owed again and goes into the organizer&rsquo;s
                  next payout; prepare it again from the organizer&rsquo;s payout page.
                </p>
              ) : (
                <>
                  <p>
                    Send exactly <strong className="text-text-primary">{m(payout.netMinor)}</strong>{' '}
                    by {cur.toUpperCase() === 'INR' ? 'NEFT or IMPS' : 'ACH or wire'} to{' '}
                    {destinationWords(dest) ?? "the organizer's verified account"}. ETicketsGo does
                    not send it; you do, from the bank.
                  </p>
                  {payout.hold ? <Blockers items={[payout.hold]} /> : null}
                  {dest ? (
                    <RevealBankDetails
                      accountId={dest.id}
                      amount={m(payout.netMinor)}
                      disabled={action === 'HELD'}
                    />
                  ) : null}
                </>
              )}
            </Step>
            <Step
              n={3}
              title="Record the transfer"
              state={
                payout.status === 'PAID'
                  ? 'done'
                  : action === 'PAYABLE'
                    ? 'current'
                    : action === 'HELD'
                      ? 'blocked'
                      : 'todo'
              }
            >
              {payout.status === 'PAID' ? (
                <p>
                  Recorded {payout.paidAt ? recordedAt(payout.paidAt) : ''}
                  {payout.paidReference ? ` with bank reference ${payout.paidReference}` : ''}.
                </p>
              ) : payout.status === 'FAILED' ? null : (
                <>
                  <p>
                    After the bank confirms it: the bank&rsquo;s reference (UTR), the amount typed
                    again, and your authenticator code. Only then is the payout paid, and only once.
                  </p>
                  {action === 'PAYABLE' ? (
                    <Button onClick={() => setPaying(true)}>Record bank transfer…</Button>
                  ) : action === 'MISSING_DUTY' ? (
                    <p className="text-text-muted">
                      {missingDutyNote('mark payouts paid', 'PAYOUT_EXECUTE')}
                    </p>
                  ) : null}
                </>
              )}
            </Step>
          </Steps>
        </Card>
      )}

      <ProviderFunds payoutId={payout.id} currency={cur} />

      <Card title="Other actions">
        {action === 'PAYABLE' ? (
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <p className="max-w-prose text-brand-ui text-text-secondary">
              Record the transfer in step 3 above once the bank has sent it.
            </p>
            <div className="shrink-0 border-t border-border pt-4 sm:border-l sm:border-t-0 sm:pl-4 sm:pt-0">
              <Button variant="ghost" onClick={() => setFailing(true)}>
                Record as failed…
              </Button>
            </div>
          </div>
        ) : action === 'HELD' ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-brand-ui text-status-warning">On hold: see the reason above.</p>
            <Button variant="ghost" onClick={() => setFailing(true)}>
              Record as failed…
            </Button>
          </div>
        ) : action === 'PAID' && mayExecute ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-brand-ui text-text-secondary">
              If the bank returns this transfer, record it so the money goes back into the next
              settlement.
            </p>
            <Button variant="ghost" onClick={() => setFailing(true)}>
              Returned by the bank…
            </Button>
          </div>
        ) : action === 'MISSING_DUTY' ? (
          <p className="text-brand-ui text-text-muted">
            {missingDutyNote('mark payouts paid', 'PAYOUT_EXECUTE')}
          </p>
        ) : (
          <p className="text-brand-ui text-text-muted">Nothing to do on this payout.</p>
        )}
      </Card>

      <AllocationsTable payout={payout} />

      <Card title="History">
        {payout.history.length === 0 ? (
          <p className="text-brand-ui text-text-muted">Nothing has been recorded about this yet.</p>
        ) : (
          <ol className="space-y-3">
            {payout.history.map((h, i) => (
              <li key={i} className="flex gap-3 text-brand-ui">
                <span
                  aria-hidden
                  className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-action-primary"
                />
                <div className="min-w-0">
                  <p
                    className={
                      h.details.outcome === 'REFUSED' ? 'text-status-error' : 'text-text-primary'
                    }
                  >
                    {h.details.outcome === 'REFUSED'
                      ? `Recording as paid was refused${
                          typeof h.details.reasonCode === 'string'
                            ? ` (${h.details.reasonCode.toLowerCase().replace(/_/g, ' ')})`
                            : ''
                        }`
                      : (ACTION_WORDS[h.action] ?? h.action)}
                  </p>
                  <p className="text-brand-meta text-text-muted [overflow-wrap:anywhere]">
                    {recordedAt(h.at)}
                    {h.actorEmail ? ` · ${h.actorEmail}` : ''}
                    {typeof h.details.reference === 'string'
                      ? ` · bank reference ${h.details.reference}`
                      : ''}
                    {typeof h.details.reason === 'string' ? ` · ${h.details.reason}` : ''}
                    {typeof h.details.note === 'string' ? ` · note: ${h.details.note}` : ''}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        )}
      </Card>

      <MarkPaidDialog payout={paying ? payout : null} onClose={() => setPaying(false)} />
      <FailPayoutDialog payout={failing ? payout : null} onClose={() => setFailing(false)} />
    </div>
  );
}

function Check({ ok, yes, no }: { ok: boolean; yes: string; no: string }) {
  return (
    <li className={ok ? 'text-status-success' : 'text-status-warning'}>
      <span aria-hidden>{ok ? '✓ ' : '! '}</span>
      {ok ? yes : no}
    </li>
  );
}

type Allocation = PayoutDetail['allocations'][number];

function AllocationsTable({ payout }: { payout: PayoutDetail }) {
  const cur = payout.currency;
  const digits = moneyFractionDigits(
    payout.allocations.flatMap((a) => [
      a.subtotalMinor,
      a.allocatedNetMinor,
      a.bookingFeeMinor + a.paymentFeeMinor,
      a.discountMinor + a.organizerFeeMinor + a.refundShareMinor,
    ]),
    cur,
  );
  const money = (minor: number, c: string) => formatMoney(minor, c, undefined, digits);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return payout.allocations.filter(
      (a) =>
        !needle ||
        (a.bookingReference ?? '').toLowerCase().includes(needle) ||
        (a.eventTitle ?? '').toLowerCase().includes(needle),
    );
  }, [payout.allocations, search]);
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const current = Math.min(page, totalPages);
  const shown = rows.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);

  const exportCsv = () =>
    downloadCsv(
      `payout-${payout.id.slice(-8)}.csv`,
      toCsv(
        [
          'Booking reference',
          'Event',
          'Confirmed at (UTC)',
          'Tickets',
          `Ticket amount (${cur})`,
          'Discount',
          'Fees paid by organizer',
          'Refund (organizer share)',
          'Fees paid by buyer',
          'Paid to organizer',
        ],
        rows.map((a) => [
          a.bookingReference ?? '',
          a.eventTitle ?? '',
          a.confirmedAt ?? '',
          a.ticketCount,
          minorAsDecimal(a.subtotalMinor),
          minorAsDecimal(a.discountMinor),
          minorAsDecimal(a.organizerFeeMinor),
          minorAsDecimal(a.refundShareMinor),
          minorAsDecimal(a.bookingFeeMinor + a.paymentFeeMinor),
          minorAsDecimal(a.allocatedNetMinor),
        ]),
      ),
    );

  const columns: Column<Allocation>[] = [
    {
      key: 'booking',
      header: 'Booking',
      render: (a) => (
        <div className="min-w-0">
          <Link
            href={`/admin/bookings/${a.bookingId}`}
            className="font-medium text-action-primary hover:underline"
          >
            {a.bookingReference ?? 'No reference'}
          </Link>
          <p className="text-brand-meta text-text-muted">
            {a.eventTitle ?? 'Event'}
            {a.confirmedAt ? ` · ${recordedAt(a.confirmedAt)}` : ''}
          </p>
        </div>
      ),
    },
    { key: 'tickets', header: 'Tickets', className: 'tabular-nums', render: (a) => a.ticketCount },
    {
      key: 'ticket',
      header: 'Ticket amount',
      className: 'whitespace-nowrap tabular-nums',
      render: (a) => money(a.subtotalMinor, cur),
    },
    {
      key: 'deductions',
      header: 'Organizer deductions',
      className: 'whitespace-nowrap tabular-nums',
      render: (a) => {
        const d = a.discountMinor + a.organizerFeeMinor + a.refundShareMinor;
        return d ? `− ${money(d, cur)}` : money(0, cur);
      },
    },
    {
      key: 'buyer',
      header: 'Buyer-paid fees',
      className: 'whitespace-nowrap tabular-nums text-text-secondary',
      render: (a) => money(a.bookingFeeMinor + a.paymentFeeMinor, cur),
    },
    {
      key: 'net',
      numeric: true,
      header: 'Paid to organizer',
      className: 'whitespace-nowrap tabular-nums font-semibold',
      render: (a) => money(a.allocatedNetMinor, cur),
    },
  ];

  return (
    <Card
      title={`Bookings settled (${payout.allocations.length})`}
      action={
        <Button variant="outline" size="sm" onClick={exportCsv} disabled={rows.length === 0}>
          <Download className="h-4 w-4" /> Export CSV
        </Button>
      }
    >
      {payout.allocations.length === 0 ? (
        <p className="text-brand-ui text-text-muted">
          This payout was raised before payouts recorded their bookings, so its breakdown by booking
          is not available. Its totals above are as recorded.
        </p>
      ) : (
        <>
          <div className="mb-4 max-w-md">
            <SearchInput
              value={search}
              onChange={(v) => {
                setSearch(v);
                setPage(1);
              }}
              placeholder="Search booking reference or event…"
            />
          </div>
          <DataTable
            caption="Bookings settled by this payout"
            density="compact"
            mobile="cards"
            columns={columns}
            rows={shown}
            rowKey={(a) => a.bookingId}
            empty={<EmptyState title="No bookings match" />}
          />
          {totalPages > 1 && (
            <div className="mt-4">
              <Pagination page={current} totalPages={totalPages} onChange={setPage} />
            </div>
          )}
        </>
      )}
    </Card>
  );
}

/*
  Has the provider given the platform this money yet? A person pays the organizer from the
  platform's bank account, and a transfer is recorded only once they have. Asked only when
  someone presses the button: it calls Razorpay or Stripe, and what they report as settled is kept
  as evidence - so the payout above is read again, and its hold clears once everything is in.
*/
function ProviderFunds({ payoutId, currency }: { payoutId: string; currency: string }) {
  const [asked, setAsked] = useState(false);
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['admin', 'payout', payoutId, 'provider-funds'],
    queryFn: () => api.admin.payoutProviderFunds(payoutId),
    enabled: asked,
    retry: false,
  });
  useEffect(() => {
    if (q.dataUpdatedAt) {
      void qc.invalidateQueries({ queryKey: ['admin', 'payout', payoutId], exact: true });
    }
  }, [q.dataUpdatedAt, qc, payoutId]);
  const r = q.data;
  const pending = r ? r.items.filter((i) => i.state !== 'SETTLED') : [];
  return (
    <Card
      title="Funds from the payment provider"
      action={
        <Button
          variant="outline"
          size="sm"
          loading={q.isFetching}
          onClick={() => (asked ? q.refetch() : setAsked(true))}
        >
          {asked ? 'Check again' : 'Check with the provider'}
        </Button>
      }
    >
      {!asked ? (
        <p className="text-brand-ui text-text-secondary">
          Before paying, check that the buyers&rsquo; payments in this payout have reached the
          platform&rsquo;s bank account. Razorpay settles about two working days after a payment;
          Stripe when the balance becomes available.
        </p>
      ) : q.isError ? (
        <p className="text-brand-ui text-status-error">
          The check could not run. Try again in a moment.
        </p>
      ) : !r ? (
        <Skeleton className="h-16 w-full" />
      ) : (
        <div className="space-y-3 text-brand-ui" data-testid="provider-funds">
          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {(
              [
                ['Settled to the platform', r.settledMinor, 'text-status-success'],
                [
                  'Not settled yet',
                  r.pendingMinor,
                  r.pendingMinor ? 'text-status-warning' : 'text-text-primary',
                ],
                [
                  'Could not be checked',
                  r.unknownMinor,
                  r.unknownMinor ? 'text-status-warning' : 'text-text-primary',
                ],
              ] as const
            ).map(([label, minor, tone]) => (
              <div key={label} className="rounded-md border border-border px-3 py-2">
                <dt className="text-brand-meta text-text-muted">{label}</dt>
                <dd className={`font-semibold tabular-nums ${tone}`}>{money(minor, currency)}</dd>
              </div>
            ))}
          </dl>
          {pending.length > 0 ? (
            <ul className="space-y-1 text-brand-meta text-text-secondary">
              {pending.slice(0, 20).map((i) => (
                <li key={`${i.provider}-${i.providerRef}`}>
                  {i.bookingReference ?? 'Booking'} · {i.providerRef ?? 'no provider reference'} ·{' '}
                  {i.state === 'PENDING'
                    ? `not settled${i.detail ? ` (available ${i.detail})` : ''}`
                    : 'unknown'}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-status-success">
              Every payment in this payout has settled to the platform.
            </p>
          )}
          {r.notes.map((n) => (
            <p key={n} className="text-brand-meta text-text-muted">
              {n}
            </p>
          ))}
          <p className="text-brand-meta text-text-muted">Checked {recordedAt(r.checkedAt)}.</p>
        </div>
      )}
    </Card>
  );
}
