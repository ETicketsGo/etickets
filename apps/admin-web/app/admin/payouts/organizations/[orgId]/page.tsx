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
  money,
  moneyFractionDigits,
  recordedAt,
  useToast,
  type PayoutDeskOrganization,
  type PayoutDeskRow,
} from '@eticketsgo/web-kit';
import { MoneySection } from '@/components/finance-ui';
import { MoneyStatusPill } from '@/components/money-status';
import { Blockers, Step, Steps } from '@/components/pay-steps';
import { EventHoldCard } from '@/components/event-hold';
import { useHolds } from '@/lib/capabilities';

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
          <p className="text-sm text-text-secondary">
            {name} is not owed anything right now: every online sale is paid out.
          </p>
        </Card>
      ) : (
        data.rows.map((r) => <CurrencyDesk key={r.currency} row={r} data={data} />)
      )}
      <PayoutHistory data={data} />
    </div>
  );
}

function CurrencyDesk({ row: r, data }: { row: PayoutDeskRow; data: PayoutDeskOrganization }) {
  const qc = useQueryClient();
  const toast = useToast();
  const router = useRouter();
  const mayManage = useHolds('PAYOUT_MANAGE');
  const [confirm, setConfirm] = useState(false);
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
    mutationFn: () => api.admin.preparePayout(r.organizationId),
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
  const open = r.openPayouts[0];
  const hard = r.blockers.filter((b) => b.code !== 'HELD' && b.code !== 'OPEN_DISPUTE');
  const waitingForFunds = r.nextStep === 'WAIT_FOR_FUNDS';
  const canPrepare = r.nextStep === 'PREPARE' && mayManage;
  const account = data.accounts.find((a) => a.currency.toUpperCase() === cur);

  return (
    <section className="space-y-4" aria-label={`${cur} payouts`} data-testid={`desk-${cur}`}>
      <h2 className="text-title font-semibold text-text-primary">
        {cur}{' '}
        <span className="text-caption font-normal text-text-muted">
          {r.bookings.toLocaleString()} online booking{r.bookings === 1 ? '' : 's'}
        </span>
      </h2>

      <div className="grid gap-4 lg:grid-cols-3">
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
            { label: 'Available for payout', value: m(r.availableMinor), strong: true },
            { label: 'Held (holding period)', value: m(r.heldMinor) },
            { label: 'Prepared, waiting for the transfer', value: m(r.inPayoutMinor) },
            { label: 'Already paid', value: m(r.paidMinor) },
            { label: 'Outstanding balance', value: m(r.outstandingMinor), strong: true },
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
            onClick={() => void funds.refetch()}
          >
            {funds.data ? 'Refresh' : 'Check with the provider'}
          </Button>
        }
      >
        {funds.data ? (
          <div className="space-y-2 text-sm" data-testid={`desk-funds-${cur}`}>
            <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-3">
              <div>
                <dt className="text-caption text-text-muted">Received by the platform</dt>
                <dd className="font-semibold tabular-nums text-text-primary">
                  {money(funds.data.settledMinor, cur)}
                </dd>
              </div>
              <div>
                <dt className="text-caption text-text-muted">Pending with the provider</dt>
                <dd className="font-semibold tabular-nums text-text-primary">
                  {money(funds.data.pendingMinor, cur)}
                </dd>
              </div>
              <div>
                <dt className="text-caption text-text-muted">Not confirmed</dt>
                <dd className="font-semibold tabular-nums text-text-primary">
                  {money(funds.data.unknownMinor, cur)}
                </dd>
              </div>
            </dl>
            <p className="text-caption text-text-muted">
              What buyers paid for this organizer&rsquo;s unpaid bookings, including fees, as the
              provider reports it. Checked {recordedAt(funds.data.checkedAt)}.
              {funds.data.notes.length ? ` ${funds.data.notes.join(' ')}` : ''}
            </p>
          </div>
        ) : funds.isError ? (
          <p className="text-sm text-status-error">{errorMessage(funds.error)}</p>
        ) : (
          <p className="text-sm text-text-muted">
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
              <p className="text-sm font-medium text-text-primary">
                {hard.length > 0 ? 'What stops payment' : 'Worth knowing'}
              </p>
              <Blockers items={r.blockers} />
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
                    : hard.length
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
                  <p>
                    One payout of everything available ({m(r.availableMinor)}), every booking listed
                    on its statement. No money moves.
                  </p>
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
              state={open ? (waitingForFunds ? 'blocked' : 'current') : 'todo'}
            >
              {waitingForFunds ? (
                <p className="font-medium text-text-primary">
                  Not yet: the payment provider has not paid the platform for all of this money.
                  Check with the provider below; send nothing until it has.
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
        </div>
      </Card>

      {r.heldEvents.length > 0 ? (
        <section id="events" className="scroll-mt-24 space-y-3" aria-label="Held events">
          <h3 className="font-semibold text-text-primary">Held events</h3>
          {r.heldEvents.map((e) => (
            <div key={e.eventId} className="space-y-1">
              <p className="text-sm text-text-secondary">
                <span className="font-medium text-text-primary">{e.eventTitle}</span>:{' '}
                {money(e.amountMinor, cur)} payable from {recordedAt(e.payableFrom)}
                {e.holdDays != null
                  ? ` (${e.holdDays}-day holding period${e.holdSource === 'event' ? ', set for this event' : ''})`
                  : ''}
              </p>
              <EventHoldCard
                eventId={e.eventId}
                title="Holding period · approve early payout"
                onChanged={() => void qc.invalidateQueries({ queryKey: ['admin', 'payout-desk'] })}
              />
            </div>
          ))}
        </section>
      ) : null}

      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Prepare a payout of ${m(r.availableMinor)}?`}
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
        <div className="space-y-2 text-sm text-text-secondary">
          <p>
            This prepares one payout for {data.organization.name} covering every booking that is
            available now. It does <strong className="text-text-primary">not</strong> send money.
          </p>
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
        <p className="text-sm text-text-muted">No payouts yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {data.payouts.map((p) => (
            <li
              key={p.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm"
            >
              <Link
                href={`/admin/payouts/${p.id}`}
                className="font-medium text-action-primary hover:underline"
              >
                {money(p.netMinor, p.currency)} · {recordedAt(p.createdAt)}
              </Link>
              <span className="flex items-center gap-2 text-text-secondary">
                {p.paidReference ? <span>UTR {p.paidReference}</span> : null}
                <MoneyStatusPill entity="payout" status={p.status} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {data.accounts.length > 0 ? (
        <p className="mt-3 text-caption text-text-muted">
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
