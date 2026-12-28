'use client';

/*
  ── PAY ONE ORGANIZER ───────────────────────────────────────────────────────────────────
  Everything staff need to pay an organizer, without signing in as them: what they earned and how
  (buyer-paid fees shown, never deducted), what is payable now and what is held until when, whether
  Razorpay/Stripe has paid the platform yet, what stops payment and how to clear it, and the three
  steps - prepare, transfer at the bank, record. Figures come from the payout desk API
  (PayoutDeskService), which reads the same settlement rules the payout is written with.
*/
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  api,
  Badge,
  Button,
  ButtonLink,
  Card,
  Dialog,
  ErrorState,
  PageHeader,
  Skeleton,
  errorMessage,
  EXTERNAL_PAYOUT_METHOD_LABEL,
  deskFigures,
  money,
  moneyFractionDigits,
  recordedAt,
  useAuthUser,
  useToast,
  type PayoutDeskOrganization,
  type PayoutDeskRow,
} from '@eticketsgo/web-kit';
import { MoneySection } from '@/components/finance-ui';
import { MoneyStatusPill } from '@/components/money-status';
import { Blockers, Step, Steps } from '@/components/pay-steps';
import { EventHoldCard } from '@/components/event-hold';
import { useHolds } from '@/lib/capabilities';
import { useMayRecordExternal } from '@/components/external-payout';
import { AutomaticPayoutsCard } from '@/components/automatic-payouts';

export default function OrganizerPayoutPage() {
  const { orgId } = useParams<{ orgId: string }>();
  const q = useQuery({
    queryKey: ['admin', 'payout-desk', orgId],
    queryFn: () => api.admin.payoutDeskOrganization(orgId),
  });
  if (q.isLoading) return <Skeleton className="h-96 w-full" />;
  if (q.isError || !q.data)
    return (
      <ErrorState
        message="We couldn't load this organizer's payouts. Please try again."
        onRetry={() => q.refetch()}
      />
    );
  return <OrganizerPayoutView data={q.data} />;
}

function OrganizerPayoutView({ data }: { data: PayoutDeskOrganization }) {
  const name = data.organization.name;
  return (
    <div className="space-y-6">
      <PageHeader
        title={`Pay ${name}`}
        description={`Holding period ${data.terms.holdDays} day${data.terms.holdDays === 1 ? '' : 's'} after each show · automatic settlements ${data.terms.autoGenerate ? 'on (they prepare payouts; nobody is paid automatically)' : 'off'}`}
        breadcrumbs={[{ label: 'Payouts', href: '/admin/payouts' }, { label: name }]}
      />
      {data.rows.length === 0 ? (
        <Card>
          <p className="text-brand-ui text-text-secondary">
            {name} is not owed anything right now: every online sale is paid out.
          </p>
        </Card>
      ) : (
        data.rows.map((r) => <CurrencyDesk key={r.currency} row={r} data={data} />)
      )}
      <AutomaticPayoutsCard organizationId={data.organization.id} />
      <EventHolds data={data} />
      <PayoutHistory data={data} />
    </div>
  );
}

function CurrencyDesk({ row: r, data }: { row: PayoutDeskRow; data: PayoutDeskOrganization }) {
  const qc = useQueryClient();
  const toast = useToast();
  const router = useRouter();
  const mayManage = useHolds('PAYOUT_MANAGE');
  const { user } = useAuthUser();
  const isSuperAdmin = (user?.roles ?? []).includes('SUPER_ADMIN');
  const [confirm, setConfirm] = useState(false);
  // Which held event the "approve early payout" action asked for, by id: after a release the
  // list reloads and a positional request would open the NEXT event's dialog unasked.
  const [earlyRequest, setEarlyRequest] = useState<{ eventId: string; n: number } | null>(null);
  const cur = r.currency;
  const digits = moneyFractionDigits(
    [
      r.ticketSalesMinor,
      r.customerPlatformFeesMinor,
      r.customerProcessingFeesMinor,
      r.organizerDeductionsMinor,
      r.netEarningsMinor,
      r.availableMinor,
      r.heldMinor,
      r.inPayoutMinor,
      r.paidMinor,
      r.outstandingMinor,
    ],
    cur,
  );
  const m = (minor: number) => money(minor, cur, undefined, digits);
  const funds = useQuery({
    queryKey: ['admin', 'payout-desk-funds', r.organizationId, cur],
    queryFn: () => api.admin.payoutDeskFunds(r.organizationId, cur),
    enabled: false,
  });
  const prepare = useMutation({
    mutationFn: () =>
      api.admin.preparePayout(r.organizationId, undefined, {
        companyFunds: prepareFromCompanyFunds,
      }),
    onSuccess: (written) => {
      setConfirm(false);
      void qc.invalidateQueries({ queryKey: ['admin', 'payout-desk'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'payouts'] });
      const mine = written.find((p) => p.currency.toUpperCase() === cur) ?? written[0];
      toast.push('Payout prepared. No money has moved: transfer it at the bank next.', 'success');
      if (mine) router.push(`/admin/payouts/${mine.id}`);
    },
    onError: (e) => {
      setConfirm(false);
      toast.push(errorMessage(e), 'error');
      void qc.invalidateQueries({ queryKey: ['admin', 'payout-desk'] });
    },
  });
  // A provider check records any new settlement evidence: re-read the desk so the status follows.
  const checkFunds = async () => {
    await funds.refetch();
    void qc.invalidateQueries({ queryKey: ['admin', 'payout-desk'] });
  };
  const open = r.openPayouts[0];
  const mayRecordExternal = useMayRecordExternal();
  const fig = deskFigures(r);
  const hard = r.blockers.filter(
    (b) => b.code !== 'HELD' && b.code !== 'OPEN_DISPUTE' && b.code !== 'PROVIDER_FUNDS_PENDING',
  );
  const waitingForFunds = r.nextStep === 'WAIT_FOR_FUNDS';
  /*
    Owner policy 2026-12-15: the Super Admin may prepare (and later pay) before the provider has
    settled, from company funds. The unsettled amount stays on screen as a warning.
  */
  const prepareFromCompanyFunds = !open && waitingForFunds && isSuperAdmin;
  const canPrepare = (r.nextStep === 'PREPARE' || prepareFromCompanyFunds) && mayManage;
  const account = data.accounts.find((a) => a.currency.toUpperCase() === cur);

  return (
    <section className="space-y-4" aria-label={`${cur} payouts`} data-testid={`desk-${cur}`}>
      <h2 className="text-brand-title font-semibold text-text-primary">
        {cur}{' '}
        <span className="text-brand-meta font-normal text-text-muted">
          {r.bookings.toLocaleString()} online booking{r.bookings === 1 ? '' : 's'}
        </span>
      </h2>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <MoneySection
          title="What buyers paid"
          lines={[
            { label: 'Ticket sales', value: m(r.ticketSalesMinor) },
            {
              label: 'Platform fees paid by buyers',
              value: m(r.customerPlatformFeesMinor),
              note: 'On top of the ticket price. Not taken from the organizer.',
            },
            {
              label: 'Processing fees paid by buyers',
              value: m(r.customerProcessingFeesMinor),
              note: 'On top of the ticket price. Not taken from the organizer.',
            },
          ]}
        />
        <MoneySection
          title="What the organizer earned"
          lines={[
            { label: 'Ticket sales', value: m(r.ticketSalesMinor) },
            ...(r.discountMinor ? [{ label: 'Discounts', value: `− ${m(r.discountMinor)}` }] : []),
            {
              label: 'Organizer deductions',
              value: r.organizerDeductionsMinor ? `− ${m(r.organizerDeductionsMinor)}` : m(0),
              note: 'Fees the organizer bore, and their share of refunds and lost chargebacks.',
            },
            { label: 'Net organizer earnings', value: m(r.netEarningsMinor), strong: true },
          ]}
        />
        <MoneySection
          title="Where it stands"
          testId={`desk-position-${cur}`}
          lines={[
            { label: 'Organizer earnings (net)', value: m(r.netEarningsMinor) },
            { label: 'Already paid', value: m(r.paidMinor) },
            ...(fig.paidExternally
              ? [
                  {
                    label: 'of which paid outside the console',
                    value: m(fig.paidExternally),
                    note: 'Recorded from a payment already made (UPI, PhonePe, bank transfer).',
                  },
                ]
              : []),
            { label: 'Outstanding balance', value: m(r.outstandingMinor), strong: true },
            { label: 'Held (holding period)', value: m(r.heldMinor) },
            {
              label: 'Past the holding period',
              value: m(r.availableMinor),
              note: 'Eligible by the holding period. Paid only once the provider has paid the platform.',
            },
            ...(fig.waitingForProvider
              ? [
                  {
                    label: 'Waiting for provider funds',
                    value: `${fig.settledCount} of ${fig.paymentCount} payments settled`,
                    note: `Customer payments not yet settled: ${money(fig.waitingMinor, cur)}.${
                      fig.expectedBy
                        ? fig.overdue
                          ? ` Expected by about ${fig.expectedBy}: overdue, check with the provider.`
                          : ` Expected by about ${fig.expectedBy} (estimate).`
                        : ''
                    }`,
                  },
                ]
              : []),
            { label: 'Ready to prepare now', value: m(fig.ready), strong: true },
            { label: 'Prepared, waiting for the transfer', value: m(r.inPayoutMinor) },
          ]}
        />
      </div>

      <div id="provider-funds" className="scroll-mt-24" />
      <Card
        title="Provider funds"
        action={
          <Button
            size="sm"
            variant="outline"
            loading={funds.isFetching}
            onClick={() => void checkFunds()}
          >
            {funds.data || r.lastFundsCheck ? 'Check again' : 'Check with the provider'}
          </Button>
        }
      >
        {funds.data ? (
          <div className="space-y-2 text-brand-ui" data-testid={`desk-funds-${cur}`}>
            <dl className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-3">
              <div>
                <dt className="text-brand-meta text-text-muted">Received by the platform</dt>
                <dd className="font-semibold tabular-nums text-text-primary">
                  {money(funds.data.settledMinor, cur)}
                </dd>
              </div>
              <div>
                <dt className="text-brand-meta text-text-muted">Pending with the provider</dt>
                <dd className="font-semibold tabular-nums text-text-primary">
                  {money(funds.data.pendingMinor, cur)}
                </dd>
              </div>
              <div>
                <dt className="text-brand-meta text-text-muted">Not confirmed</dt>
                <dd className="font-semibold tabular-nums text-text-primary">
                  {money(funds.data.unknownMinor, cur)}
                </dd>
              </div>
            </dl>
            <p className="text-brand-meta text-text-muted">
              What buyers paid for this organizer&rsquo;s unpaid bookings, including fees, as the
              provider reports it. Checked {recordedAt(funds.data.checkedAt)}.
              {funds.data.notes.length ? ` ${funds.data.notes.join(' ')}` : ''}
            </p>
          </div>
        ) : funds.isError ? (
          <p className="text-brand-ui text-status-error">{errorMessage(funds.error)}</p>
        ) : r.lastFundsCheck ? (
          <div className="space-y-2 text-brand-ui" data-testid={`desk-funds-last-${cur}`}>
            <dl className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-3">
              <div>
                <dt className="text-brand-meta text-text-muted">Received by the platform</dt>
                <dd className="font-semibold tabular-nums text-text-primary">
                  {money(r.lastFundsCheck.settledMinor, cur)}
                </dd>
              </div>
              <div>
                <dt className="text-brand-meta text-text-muted">Pending with the provider</dt>
                <dd className="font-semibold tabular-nums text-text-primary">
                  {money(r.lastFundsCheck.pendingMinor, cur)}
                </dd>
              </div>
              <div>
                <dt className="text-brand-meta text-text-muted">Not confirmed</dt>
                <dd className="font-semibold tabular-nums text-text-primary">
                  {money(r.lastFundsCheck.unknownMinor, cur)}
                </dd>
              </div>
            </dl>
            <p className="text-brand-meta text-text-muted">
              Last verified {recordedAt(r.lastFundsCheck.checkedAt)}:{' '}
              {r.lastFundsCheck.settledCount} of {r.lastFundsCheck.paymentCount} payments settled.
              Settled payments are kept as evidence; check again for the rest.
            </p>
          </div>
        ) : (
          <p className="text-brand-ui text-text-muted">
            Ask Razorpay or Stripe whether they have paid the platform for this money yet. A payout
            is prepared and recorded only once they have; what they report as settled is kept as
            evidence.
          </p>
        )}
      </Card>

      <Card title="Pay this organizer">
        <div className="space-y-4">
          {r.blockers.length > 0 ? (
            <div className="space-y-1">
              <p className="text-brand-ui font-medium text-text-primary">
                {hard.length > 0 ? 'What stops payment' : 'Worth knowing'}
              </p>
              <Blockers
                items={r.blockers}
                onAction={(code) => {
                  // "Approve early payout": open the first held event's form right here. A link
                  // to #events did nothing when the held list was not on the page.
                  if (code !== 'HELD' || r.heldEvents.length === 0) return false;
                  const eventId = r.heldEvents[0].eventId;
                  setEarlyRequest((prev) => ({ eventId, n: (prev?.n ?? 0) + 1 }));
                  document.getElementById('events')?.scrollIntoView({ behavior: 'smooth' });
                  return true;
                }}
              />
            </div>
          ) : null}
          <Steps label={`Paying ${data.organization.name} in ${cur}`}>
            <Step
              n={1}
              title="Prepare the payout"
              state={
                open
                  ? 'done'
                  : r.nextStep === 'PREPARE'
                    ? 'current'
                    : hard.length || fig.waitingForProvider
                      ? 'blocked'
                      : 'todo'
              }
            >
              {open ? (
                <p>
                  Prepared {recordedAt(open.createdAt)}: {m(open.netMinor)}.{' '}
                  <Link
                    href={`/admin/payouts/${open.id}`}
                    className="font-medium text-action-primary hover:underline"
                  >
                    Open the payout
                  </Link>
                </p>
              ) : (
                <>
                  {fig.waitingForProvider ? (
                    <p className="font-medium text-text-primary" data-testid={`desk-wait-${cur}`}>
                      Waiting for provider funds: {fig.settledCount} of {fig.paymentCount} payments
                      settled, {money(fig.waitingMinor, cur)} still with the provider
                      {fig.expectedBy
                        ? fig.overdue
                          ? ` (expected by about ${fig.expectedBy}: overdue, check with the provider)`
                          : ` (expected by about ${fig.expectedBy})`
                        : ''}
                      .{' '}
                      {isSuperAdmin
                        ? 'You can prepare and pay it now from company funds, or wait for the provider.'
                        : 'A payout can be prepared once all of them have settled.'}
                    </p>
                  ) : (
                    <p>
                      One payout of everything ready ({m(fig.ready || r.availableMinor)}), every
                      booking listed on its statement. No money moves.
                    </p>
                  )}
                  <Button disabled={!canPrepare} onClick={() => setConfirm(true)}>
                    Prepare payout…
                  </Button>
                  {!mayManage ? (
                    <p className="text-text-muted">Preparing needs the payout-manage duty.</p>
                  ) : null}
                </>
              )}
            </Step>
            <Step
              n={2}
              title="Transfer the money from the platform's bank"
              state={open ? (waitingForFunds && !isSuperAdmin ? 'blocked' : 'current') : 'todo'}
            >
              {waitingForFunds ? (
                <p className="font-medium text-text-primary">
                  {isSuperAdmin
                    ? 'The payment provider has not paid the platform for all of this money yet. You can still pay now from company funds; the payout asks you to confirm that.'
                    : 'Not yet: the payment provider has not paid the platform for all of this money. Check with the provider below; send nothing until it has.'}
                </p>
              ) : null}
              <p>
                {account
                  ? `To ${account.holderName}, ${account.bankName} ending ${account.accountLast4}${account.verifiedAt ? ' (verified)' : ' (NOT verified)'}. `
                  : `No ${cur} bank account on file. `}
                The full details are shown on the payout, once, with a reason.
              </p>
            </Step>
            <Step n={3} title="Record the transfer" state="todo">
              <p>
                On the payout: the bank&rsquo;s reference (UTR), the amount, your authenticator
                code.
              </p>
            </Step>
          </Steps>
          {!open && r.outstandingMinor > 0 ? (
            <div className="space-y-1 border-t border-border pt-3 text-brand-ui">
              <p className="text-text-secondary">
                Already paid this organizer outside ETicketsGo (UPI, PhonePe, a bank transfer)?
                Record it against the bookings it covered so they are not paid again. Nothing is
                sent.
              </p>
              {mayRecordExternal ? (
                <ButtonLink
                  href={`/admin/payouts/organizations/${r.organizationId}/external?currency=${cur}`}
                  variant="outline"
                  size="sm"
                >
                  Record a payment already made…
                </ButtonLink>
              ) : (
                <p className="text-brand-meta text-text-muted">
                  Recording one needs a Super Admin with the payout-execute duty.
                </p>
              )}
            </div>
          ) : null}
        </div>
      </Card>

      {r.heldEvents.length > 0 ? (
        <section id="events" className="scroll-mt-24 space-y-3" aria-label="Held events">
          <h3 className="font-semibold text-text-primary">Held events</h3>
          {r.heldEvents.map((e) => (
            <div key={e.eventId} className="space-y-1">
              <p className="text-brand-ui text-text-secondary">
                <span className="font-medium text-text-primary">{e.eventTitle}</span>:{' '}
                {money(e.amountMinor, cur)} payable from {recordedAt(e.payableFrom)}
                {e.holdDays != null
                  ? ` (${e.holdDays}-day holding period${e.holdSource === 'event' ? ', set for this event' : ''})`
                  : ''}
              </p>
              <EventHoldCard
                eventId={e.eventId}
                title="Holding period · approve early payout"
                openRequest={earlyRequest?.eventId === e.eventId ? earlyRequest.n : 0}
                onChanged={() => {
                  setEarlyRequest(null);
                  void qc.invalidateQueries({ queryKey: ['admin', 'payout-desk'] });
                }}
              />
            </div>
          ))}
        </section>
      ) : null}

      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Prepare a payout of ${m(fig.ready || r.availableMinor)}?`}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setConfirm(false)}
              disabled={prepare.isPending}
            >
              Cancel
            </Button>
            <Button loading={prepare.isPending} onClick={() => prepare.mutate()}>
              Prepare payout
            </Button>
          </>
        }
      >
        <div className="space-y-2 text-brand-ui text-text-secondary">
          <p>
            This prepares one payout for {data.organization.name} covering every booking that is
            available now. It does <strong className="text-text-primary">not</strong> send money.
          </p>
          {prepareFromCompanyFunds ? (
            <p
              className="rounded-md border border-status-warning/30 bg-tint-warning px-3 py-2 text-text-primary"
              data-testid="prepare-company-funds"
            >
              The provider has not settled {money(fig.waitingMinor, cur)} of this yet. Preparing now
              means paying it from company funds. This prepares every currency that is ready for
              this organizer, including any other currency waiting on the provider.
            </p>
          ) : null}
          <p>
            Next you transfer it from the platform&rsquo;s bank and record the transfer. The
            organizer is told the payout is ready. Your authenticator code may be asked for.
          </p>
        </div>
      </Dialog>
    </section>
  );
}

function PayoutHistory({ data }: { data: PayoutDeskOrganization }) {
  return (
    <Card
      title="Payouts"
      action={
        <ButtonLink href="/admin/payouts" variant="outline" size="sm">
          All payouts
        </ButtonLink>
      }
    >
      {data.payouts.length === 0 ? (
        <p className="text-brand-ui text-text-muted">No payouts yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {data.payouts.map((p) => (
            <li
              key={p.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-brand-ui"
            >
              <Link
                href={`/admin/payouts/${p.id}`}
                className="font-medium text-action-primary hover:underline"
              >
                {money(p.netMinor, p.currency)} · {recordedAt(p.createdAt)}
              </Link>
              <span className="flex items-center gap-2 text-text-secondary">
                {p.origin === 'EXTERNAL' ? (
                  <Badge tone="info">
                    Paid outside
                    {p.external ? ` · ${EXTERNAL_PAYOUT_METHOD_LABEL[p.external.method]}` : ''}
                  </Badge>
                ) : null}
                {p.external?.fundingSource === 'OWNER_FUNDED' ? (
                  <Badge tone={p.external.reimbursedAt ? 'success' : 'warning'}>
                    {p.external.reimbursedAt ? 'Owner reimbursed' : 'Owner advance'}
                  </Badge>
                ) : null}
                {p.paidReference ? (
                  <span>
                    {p.origin === 'EXTERNAL' ? 'Ref' : 'UTR'} {p.paidReference}
                  </span>
                ) : null}
                <MoneyStatusPill entity="payout" status={p.status} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {data.accounts.length > 0 ? (
        <p className="mt-3 text-brand-meta text-text-muted">
          Bank accounts:{' '}
          {data.accounts
            .map(
              (a) =>
                `${a.currency.toUpperCase()} ${a.bankName} ending ${a.accountLast4} (${a.disputedAt ? 'reported wrong' : a.rejectedAt ? 'turned down' : a.verifiedAt ? 'verified' : 'not verified'})`,
            )
            .join(' · ')}
          .{' '}
          <Link href="/admin/payouts#bank-accounts" className="text-action-primary hover:underline">
            Bank accounts
          </Link>
          {data.accounts.some((a) => !a.verifiedAt) ? (
            <span className="ml-2 inline-block">
              <Badge tone="warning">Needs checking</Badge>
            </span>
          ) : null}
        </p>
      ) : null}
    </Card>
  );
}

/** Every event with its own holding period: the terms that actually apply to it. */
function EventHolds({ data }: { data: PayoutDeskOrganization }) {
  const holds = data.eventHolds ?? [];
  if (holds.length === 0) return null;
  return (
    <div data-testid="desk-event-holds">
      <Card title="Event holding periods">
        <ul className="divide-y divide-border text-brand-ui">
          {holds.map((h) => (
            <li
              key={h.eventId}
              className="flex flex-wrap items-baseline justify-between gap-2 py-2"
            >
              <span className="text-text-primary">{h.eventTitle}</span>
              <span className="text-text-secondary">
                {h.holdDays} day{h.holdDays === 1 ? '' : 's'} (organizer terms {data.terms.holdDays}
                ){h.reason ? ` · ${h.reason}` : ''}
              </span>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
