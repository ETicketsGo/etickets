'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { AutomaticPayouts } from './automatic-payouts';
import {
  AlertTriangle,
  Banknote,
  CheckCircle2,
  ExternalLink,
  Info,
  Link2,
  XCircle,
} from 'lucide-react';
import {
  api,
  Badge,
  Button,
  Card,
  DataTable,
  Dialog,
  Input,
  Skeleton,
  StatusBadge,
  ErrorState,
  PageHeader,
  money,
  moneyFractionDigits,
  dateOnly,
  summaryFigures,
  titleCase,
  useToast,
  errorMessage,
  type Column,
  type Payout,
} from '@eticketsgo/web-kit';
import { useOrg } from '@/components/org-context';
import { connectWords } from '@/lib/connect-onboarding-words';
import {
  razorpayPanelMessage,
  stripePanelMessage,
  type MarketScope,
  type PanelMessage,
} from '@/lib/provider-panel-messages';
import { payoutSetupErrorMessage } from '@/lib/payout-setup-errors';
import {
  settlementFundsNote,
  settlementPaidOutsideNote,
  settlementStatusLabel,
  settlementStatusWords,
} from '@/lib/manual-payouts';
import { settlementReadiness } from '@/lib/settlement-readiness';
import { downloadCsv, minorAsDecimal, toCsv, type CsvCell } from '@/lib/csv';
import { BankAccount } from './bank-account';
import { PayoutStatus } from './payout-status';
import { SetupFailure } from './setup-failure';

export default function PayoutsPage() {
  return (
    <Suspense fallback={<Skeleton className="h-40" />}>
      <PayoutsInner />
    </Suspense>
  );
}

function PayoutsInner() {
  const { activeOrg, activeOrgSentenceName } = useOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const [confirmOpen, setConfirmOpen] = useState(false);

  /*
    Which provider settles this organizer, from where they are registered: India is Razorpay
    Route, everywhere else is Stripe Connect. A second provider is offered only when the
    markets they actually sell in include one it serves.
  */
  /*
    The markets come from the SAME account-state response the summary card reads (one query key,
    one request), so the panels shown below and the lines in the summary above are always about
    the same providers. They were derived twice - here from the dashboard's analytics, there by
    the server - which is how the two could drift.
  */
  const stateQ = useQuery({
    queryKey: ['organizer', 'payout-account-state', activeOrg.id],
    queryFn: () => api.payouts.accountState(activeOrg.id),
  });
  const entries = stateQ.data?.providers ?? [];
  const showStripe = entries.some((e) => e.provider === 'STRIPE');
  const showRazorpay = entries.some((e) => e.provider === 'RAZORPAY');
  // What each panel may say about selling depends on which markets this organizer trades in.
  const scope: MarketScope = { inr: showRazorpay, card: showStripe };

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['payouts', activeOrg.id],
    queryFn: () => api.payouts.forOrg(activeOrg.id),
  });

  /*
    Where the money stands, in the four steps of a manual settlement: held (the event has not
    finished or its holding period has not passed), ready to settle, waiting for our team to pay,
    paid. Read from the same summary the Finance page uses; one figure per currency.
  */
  const summaryQ = useQuery({
    queryKey: ['payouts', 'summary', activeOrg.id],
    queryFn: () => api.payouts.summary(activeOrg.id),
  });

  const readiness = settlementReadiness(summaryQ.data, (iso) => dateOnly(iso));

  const generate = useMutation({
    mutationFn: () => api.payouts.generate(activeOrg.id),
    onSuccess: (created) => {
      toast.push(
        created.length === 1
          ? 'Settlement generated.'
          : `${created.length} settlements generated — one per currency.`,
        'success',
      );
      qc.invalidateQueries({ queryKey: ['payouts', activeOrg.id] });
      setConfirmOpen(false);
    },
    onError: (e) => {
      toast.push(errorMessage(e), 'error');
      setConfirmOpen(false);
    },
  });

  /*
    Each payout in its own currency. They were all printed as rupees, and generated as rupees
    too, whatever the tickets had been sold in.
  */
  const columns: Column<Payout>[] = [
    { key: 'created', header: 'Created', render: (p) => dateOnly(p.createdAt) },
    { key: 'currency', header: 'Currency', render: (p) => p.currency },
    {
      numeric: true,
      key: 'gross',
      header: 'Gross',
      render: (p) => money(p.grossMinor, p.currency),
    },
    /*
      Booking and payment fees are paid by the BUYER on top of the ticket and are reported, not
      deducted (currency-settlement.calculator: net = gross - discount - organizer fee - refund).
      Headed plain "Fees" between Gross and Net, the row "Gross 1,598 / Fees 52.36 / Net 1,598"
      read as arithmetic that did not add up. The header says whose fees they are, and the
      sentence above the table says what Net is.
    */
    {
      key: 'fees',
      numeric: true,
      header: 'Buyer fees',
      render: (p) => money(p.bookingFeeMinor + p.paymentFeeMinor, p.currency),
    },
    { key: 'refunds', header: 'Refunds', render: (p) => money(p.refundMinor, p.currency) },
    {
      key: 'net',
      numeric: true,
      header: 'Net',
      render: (p) => <span className="font-semibold">{money(p.netMinor, p.currency)}</span>,
    },
    {
      key: 'status',
      header: 'Status',
      render: (p) => {
        const note = settlementFundsNote(p) ?? settlementPaidOutsideNote(p, dateOnly);
        return (
          <div className="space-y-1">
            <StatusBadge status={p.status} label={settlementStatusLabel(p)} />
            {note ? (
              <p className="max-w-[16rem] text-brand-meta text-text-muted" data-testid="funds-note">
                {note}
              </p>
            ) : null}
          </div>
        );
      },
    },
    {
      numeric: true,
      key: 'paid',
      header: 'Paid',
      render: (p) => (p.paidAt ? dateOnly(p.paidAt) : '—'),
    },
    {
      key: 'statement',
      header: 'Statement',
      render: (p) => <StatementButton payout={p} />,
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Payouts"
        description="Connect your payout account and review settlement records for your organization."
      />

      {/*
        Status first, then the details. The question an organizer opens this page with is "can I
        be paid, and is anybody waiting on me" - not "what are my bank details", which they
        already know.
      */}
      <PayoutStatus orgId={activeOrg.id} />
      <AutomaticPayouts orgId={activeOrg.id} />

      {/* The target of every "Add bank account" link (`#bank-account`). */}
      <div id="bank-account" className="scroll-mt-24">
        <BankAccount orgId={activeOrg.id} />
      </div>

      {/*
        ── ONE PROVIDER, THE ONE THEY CAN ACTUALLY USE ────────────────────────────────
        Both cards used to be shown to everybody. An Indian organizer was offered Stripe
        Connect, which does not settle to them, and a US one was offered Razorpay Route,
        which does not exist for them - each reading as a setup step they had failed to
        complete. Which provider settles an organizer's money is decided by where they are
        registered, so that is what decides the card.

        The other appears only when they are genuinely selling in its market, which the
        dashboard's own market list is the evidence for. Nothing is hidden that anybody can
        use; what is hidden is a dead end.
      */}
      {showStripe ? <StripePayoutSetup orgId={activeOrg.id} scope={scope} /> : null}
      {showRazorpay ? <RazorpayPayoutSetup orgId={activeOrg.id} scope={scope} /> : null}
      {stateQ.data && !showStripe && !showRazorpay ? (
        <Card title="Payout provider">
          <p className="text-brand-ui text-text-secondary">
            Tell us where your business is registered in{' '}
            <strong>Settings &rarr; Legal and tax details</strong> and the right payout setup
            appears here. Until then your settlements are paid by bank transfer to the account
            above.
          </p>
        </Card>
      ) : null}

      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <h2 className="text-brand-title font-semibold text-text-primary">Settlements</h2>
          <Button
            loading={generate.isPending}
            disabled={!readiness.canGenerate}
            aria-describedby={readiness.reason ? 'generate-reason' : undefined}
            onClick={() => setConfirmOpen(true)}
          >
            Generate settlement
          </Button>
        </div>
        {readiness.reason ? (
          <p
            id="generate-reason"
            className="text-brand-ui text-text-secondary"
            data-testid="generate-reason"
          >
            {readiness.reason}
          </p>
        ) : null}
        {/*
          Said here rather than only in the refusal. An organizer who can see the sales on
          their dashboard and cannot settle them reads that as a fault; the holding period is
          a rule, and a rule people know about is not a surprise.
        */}
        <p className="text-brand-meta text-text-muted">
          An event&rsquo;s revenue can be settled once the event has finished and its holding period
          {summaryQ.data
            ? ` (${summaryQ.data.holdDays} day${summaryQ.data.holdDays === 1 ? '' : 's'})`
            : ''}{' '}
          has passed, and is sent once the payment provider (Razorpay or Stripe) has paid the
          buyers&rsquo; money to ETicketsGo. Refunds from that event come off the settlement that
          covers it.
        </p>
        {(summaryQ.data?.currencies ?? []).length > 0 ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="settlement-position">
            {summaryQ.data!.currencies.map((c) => {
              // One decimal shape per card: "₹600" above "₹18,274.18" read as different numbers.
              const digits = moneyFractionDigits(
                [c.held, Math.max(0, c.net), c.pending, c.paid],
                c.currency,
              );
              const cm = (minor: number) => money(minor, c.currency, undefined, digits);
              const fig = summaryFigures(c);
              return (
                <Card key={c.currency} title={`Settlement position (${c.currency})`} padding="md">
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-brand-ui">
                    <dt className="text-text-muted">
                      Held
                      {readiness.earliestByCurrency[c.currency] && c.held > 0 ? (
                        <span className="block text-brand-meta">
                          first from {dateOnly(readiness.earliestByCurrency[c.currency])}
                        </span>
                      ) : null}
                    </dt>
                    <dd className="text-right">{cm(c.held)}</dd>
                    <dt className="text-text-muted">Past the holding period</dt>
                    <dd className="text-right">{cm(Math.max(0, c.net))}</dd>
                    {fig.waitingForProvider ? (
                      <>
                        <dt className="text-text-muted">
                          Waiting for the payment provider
                          <span className="block text-brand-meta">
                            {fig.settledCount} of {fig.paymentCount} payments received
                            {fig.expectedBy ? `, rest by about ${dateOnly(fig.expectedBy)}` : ''}
                          </span>
                        </dt>
                        <dd className="text-right" data-testid="provider-waiting">
                          {fig.paymentCount - fig.settledCount} payment
                          {fig.paymentCount - fig.settledCount === 1 ? '' : 's'}
                        </dd>
                      </>
                    ) : null}
                    <dt className="text-text-muted">Ready to settle</dt>
                    <dd className="text-right" data-testid="ready-to-settle">
                      {cm(fig.ready)}
                    </dd>
                    <dt className="text-text-muted">Raised, waiting to be paid</dt>
                    <dd className="text-right">{cm(c.pending)}</dd>
                    <dt className="text-text-muted">
                      Paid
                      {fig.paidExternally ? (
                        <span className="block text-brand-meta">
                          {cm(fig.paidExternally)} paid to you directly
                        </span>
                      ) : null}
                    </dt>
                    <dd className="text-right font-semibold">{cm(c.paid)}</dd>
                  </dl>
                </Card>
              );
            })}
          </div>
        ) : null}
        {/*
          Each held event, its amount and the first day it can be settled. The organizer's
          question is "when", and the summary already knows; this is the same list the Finance
          page shows, put beside the button it decides.
        */}
        {readiness.upcoming.length > 0 ? (
          <Card title="Coming up" padding="md">
            <ul className="divide-y divide-border" data-testid="settlement-upcoming">
              {readiness.upcoming.map((u) => (
                <li
                  key={`${u.eventId}-${u.currency}`}
                  className="flex flex-wrap items-baseline justify-between gap-2 py-2 text-brand-ui"
                >
                  <span className="min-w-0 font-medium text-text-primary">{u.eventTitle}</span>
                  <span className="text-text-secondary">
                    <span className="font-semibold tabular-nums text-text-primary">
                      {money(u.amountMinor, u.currency)}
                    </span>{' '}
                    can be settled from {dateOnly(u.payableFrom)}
                    {u.holdNote ? (
                      <span className="block text-brand-meta text-text-muted">{u.holdNote}</span>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-brand-meta text-text-muted">
              From the day the event ends plus the holding period, if it ends as scheduled. Refunds
              before then reduce the amount. Being paid is a separate step after you generate the
              settlement.
            </p>
          </Card>
        ) : null}
        <p className="text-brand-meta text-text-muted">
          Net is what you are paid: gross ticket sales less discounts, your platform fee and
          refunds. Buyer fees are the booking and payment fees your buyers paid on top of the ticket
          price; they are shown for reference and are not taken from you.
        </p>
        <DataTable
          columns={columns}
          rows={data}
          loading={isLoading}
          rowKey={(p) => p.id}
          error={isError ? "We couldn't load this. Please try again." : undefined}
          onRetry={() => refetch()}
          empty={
            <div className="p-8 text-center text-text-muted">
              No settlements yet. Once an event has finished and its holding period has passed,
              generate a settlement to see what you will be paid for it.
            </div>
          }
        />
      </div>

      <Dialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title="Generate settlement?"
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => setConfirmOpen(false)}
              disabled={generate.isPending}
            >
              Cancel
            </Button>
            <Button loading={generate.isPending} onClick={() => generate.mutate()}>
              Generate
            </Button>
          </>
        }
      >
        {/*
          The QUALIFIED name, not `activeOrg.name`.

          Two organizations can share a display name, and this dialog creates the records that
          decide who gets paid. A settlement raised against the wrong entity is not something the
          organizer can take back, so this is the one sentence that must say exactly which.
        */}
        This creates settlement records for {activeOrgSentenceName} covering all unsettled revenue —
        one for each currency you have sold in. Continue?
      </Dialog>
    </div>
  );
}

/** Charges/payouts enablement pill (colour dot + label, never colour alone). */
function EnabledBadge({ label, on }: { label: string; on: boolean }) {
  return (
    <Badge tone={on ? 'success' : 'neutral'}>
      {on ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
      {label}
    </Badge>
  );
}

/** A provider panel's one sentence about selling and being paid. Words carry the meaning. */
function PanelNotice({ message }: { message: PanelMessage | null }) {
  if (!message) return null;
  const Icon =
    message.tone === 'warning' ? AlertTriangle : message.tone === 'success' ? CheckCircle2 : Info;
  const colour =
    message.tone === 'warning'
      ? 'border-status-warning/30 bg-status-warning/8 text-status-warning'
      : message.tone === 'success'
        ? 'border-status-success/30 bg-status-success/8 text-status-success'
        : 'border-status-info/30 bg-tint-info text-text-secondary';
  return (
    <div className={`flex items-start gap-2 rounded-md border px-4 py-3 text-brand-ui ${colour}`}>
      <Icon className="mt-0.5 h-4 w-4 shrink-0" />
      <span>{message.text}</span>
    </div>
  );
}

function StripePayoutSetup({ orgId, scope }: { orgId: string; scope: MarketScope }) {
  const params = useSearchParams();
  // Starting setup is owner-only on the API; a manager is told so instead of offered a button.
  const { can } = useOrg();
  const onboarding = params.get('onboarding'); // 'return' | 'refresh' | null
  const toast = useToast();

  const {
    data: status,
    isLoading,
    isError,
    refetch,
  } = useQuery({
    queryKey: ['org-payments-status', orgId],
    queryFn: () => api.organizerPayments.status(orgId),
  });

  // Re-fetch when Stripe sends the organizer back from the hosted onboarding flow.
  useEffect(() => {
    if (onboarding === 'return' || onboarding === 'refresh') void refetch();
  }, [onboarding, refetch]);

  /*
    Mapped by error code, not `errorMessage(e)`: that printed "Something went wrong." for a 500
    and Stripe's own sentence about our platform account for a 502. The same sentence stays on
    the card (SetupFailure) after the toast has gone.
  */
  const startOnboarding = useMutation({
    mutationFn: () => api.organizerPayments.onboardingLink(orgId),
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
    onError: (e) => toast.push(payoutSetupErrorMessage(e), 'error'),
  });

  const openDashboard = useMutation({
    mutationFn: () => api.organizerPayments.dashboardLink(orgId),
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
    onError: (e) => toast.push(payoutSetupErrorMessage(e), 'error'),
  });

  if (isLoading) {
    return (
      <Card title="Payouts (Stripe)">
        <Skeleton className="h-28" />
      </Card>
    );
  }
  if (isError || !status) {
    return (
      <Card title="Payouts (Stripe)">
        <ErrorState
          message="We couldn't load your payout status. Please try again."
          onRetry={() => refetch()}
        />
      </Card>
    );
  }

  const needsSetup = !status.hasAccount || !status.chargesEnabled || !status.payoutsEnabled;

  return (
    <Card
      title="Payouts (Stripe)"
      action={
        <div className="flex flex-wrap justify-end gap-2">
          {needsSetup && can.ownerActions && (
            <Button loading={startOnboarding.isPending} onClick={() => startOnboarding.mutate()}>
              <Banknote className="h-4 w-4" />
              {status.hasAccount ? 'Continue payout setup' : 'Set up payouts'}
            </Button>
          )}
          {status.chargesEnabled && can.ownerActions && (
            <Button
              variant="outline"
              loading={openDashboard.isPending}
              onClick={() => openDashboard.mutate()}
            >
              <ExternalLink className="h-4 w-4" /> View Stripe dashboard
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4">
        {/* Stripe is the provider whose setup gates sales (dollars and Canadian dollars). */}
        <PanelNotice message={stripePanelMessage(status, scope)} />

        <SetupFailure error={startOnboarding.error ?? openDashboard.error} />
        {needsSetup && !can.ownerActions && (
          <p className="text-brand-ui text-text-secondary">
            Only the owner of this organization can set up payouts. Ask your owner to do this step.
          </p>
        )}

        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <dt className="text-brand-meta text-text-muted">Payout account</dt>
            {/* Words, not the enum - the same change as the India card below. */}
            <dd className="mt-1 text-brand-control text-text-primary">
              {connectWords(status.onboardingStatus).label}
            </dd>
            {connectWords(status.onboardingStatus).note && (
              <dd className="mt-0.5 text-brand-meta text-text-muted">
                {connectWords(status.onboardingStatus).note}
              </dd>
            )}
          </div>
          <div>
            <dt className="text-brand-meta text-text-muted">Account</dt>
            <dd className="mt-1 flex flex-wrap gap-2">
              <EnabledBadge label="Charges" on={status.chargesEnabled} />
              <EnabledBadge label="Payouts" on={status.payoutsEnabled} />
              <EnabledBadge label="Details submitted" on={status.detailsSubmitted} />
            </dd>
          </div>
        </dl>

        {status.disabledReason && (
          <p className="text-brand-ui text-status-error">
            <span className="font-medium">Account restricted:</span>{' '}
            {titleCase(status.disabledReason.replaceAll('.', ' '))}
          </p>
        )}

        {status.requirementsDue.length > 0 && (
          <div>
            <p className="mb-1.5 text-brand-meta font-medium text-text-muted">
              Information still required
            </p>
            <ul className="list-disc space-y-0.5 pl-5 text-brand-ui text-text-secondary">
              {status.requirementsDue.map((req) => (
                <li key={req}>{titleCase(req.replaceAll('.', ' ').replaceAll('_', ' '))}</li>
              ))}
            </ul>
          </div>
        )}

        <p className="text-brand-meta text-text-muted">
          Payouts are handled by Stripe ({status.country?.toUpperCase()} ·{' '}
          {status.currency?.toUpperCase()}). Stripe holds the bank details you give them and we
          never see them.
        </p>
      </div>
    </Card>
  );
}

/**
 * India payout setup via Razorpay Route. The organizer's Linked Account is
 * created + KYC-verified in the Razorpay dashboard; here they only paste its
 * (non-secret) account id so the platform can settle to it. No API secret is
 * ever shown or requested.
 */
function RazorpayPayoutSetup({ orgId, scope }: { orgId: string; scope: MarketScope }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [linkedAccountId, setLinkedAccountId] = useState('');

  const {
    data: status,
    isLoading,
    isError,
    refetch,
  } = useQuery({
    queryKey: ['org-payments-razorpay-status', orgId],
    queryFn: () => api.organizerPayments.razorpayStatus(orgId),
  });

  const link = useMutation({
    mutationFn: () => api.organizerPayments.razorpayLink(orgId, linkedAccountId.trim()),
    onSuccess: () => {
      toast.push('Razorpay linked account connected.', 'success');
      qc.invalidateQueries({ queryKey: ['org-payments-razorpay-status', orgId] });
      setLinkedAccountId('');
    },
    onError: (e) => toast.push(payoutSetupErrorMessage(e), 'error'),
  });

  if (isLoading) {
    return (
      <Card title="Payouts (Razorpay · India)">
        <Skeleton className="h-28" />
      </Card>
    );
  }
  if (isError || !status) {
    return (
      <Card title="Payouts (Razorpay · India)">
        <ErrorState
          message="We couldn't load your Razorpay payout status. Please try again."
          onRetry={() => refetch()}
        />
      </Card>
    );
  }

  const canLink = status.routeEnabled && !status.hasAccount;

  /*
    Route off: rupee payouts are manual settlements, which work. The card used to show the
    automatic-transfer account instead - "Payout not ready", Charges and Payouts switched off,
    "Payouts are settled via Razorpay Route" - none of which is how this organizer is paid.
  */
  if (!status.routeEnabled) {
    return (
      <Card
        title="Payouts (India, rupees)"
        action={<Badge tone="neutral">Manual settlements</Badge>}
      >
        <div className="space-y-3" data-testid="razorpay-manual">
          <PanelNotice message={razorpayPanelMessage(status, scope)} />
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <dt className="text-brand-meta text-text-muted">How you are paid</dt>
              <dd className="mt-1 text-brand-control text-text-primary">
                Bank transfer from ETicketsGo, for each settlement you generate below
              </dd>
            </div>
            <div>
              <dt className="text-brand-meta text-text-muted">Automatic payouts</dt>
              <dd className="mt-1 text-brand-control text-text-primary">Not enabled</dd>
            </div>
          </dl>
          <p className="text-brand-meta text-text-muted">
            A settlement can be generated once an event has finished and its holding period has
            passed. We then pay it by bank transfer to your verified account and record the
            bank&rsquo;s reference, and it shows here as Paid.
          </p>
        </div>
      </Card>
    );
  }

  return (
    <Card
      title="Payouts (Razorpay · India)"
      action={
        <Badge tone={status.payoutReady ? 'success' : 'neutral'}>
          {status.payoutReady ? (
            <CheckCircle2 className="h-3.5 w-3.5" />
          ) : (
            <XCircle className="h-3.5 w-3.5" />
          )}
          {status.payoutReady ? 'Payout ready' : 'Payout not ready'}
        </Badge>
      }
    >
      <div className="space-y-4">
        {/*
          Payouts only. Rupee checkout never reads this account, so nothing here may suggest it
          blocks a sale - see lib/provider-panel-messages.ts for what the server enforces.

          The sentence used to read "Razorpay Route is not yet enabled for this platform -
          payouts are held; contact support to enable Route settlements", which named a provider
          product, stated OUR configuration and sent the organizer to support for it.
        */}
        <PanelNotice message={razorpayPanelMessage(status, scope)} />

        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <dt className="text-brand-meta text-text-muted">Payout account</dt>
            {/*
              Words, not the enum. This printed PENDING_VERIFICATION and RESTRICTED and REJECTED
              as they are spelled in our database.
            */}
            <dd className="mt-1 text-brand-control text-text-primary">
              {connectWords(status.onboardingStatus).label}
            </dd>
            {connectWords(status.onboardingStatus).note && (
              <dd className="mt-0.5 text-brand-meta text-text-muted">
                {connectWords(status.onboardingStatus).note}
              </dd>
            )}
          </div>
          <div>
            <dt className="text-brand-meta text-text-muted">Account</dt>
            {/*
              No "Route" badge. Route is a capability of OUR platform account, not of theirs, so
              showing it here invited an organizer to read our configuration as their own fault.
            */}
            <dd className="mt-1 flex flex-wrap gap-2">
              <EnabledBadge label="Charges" on={status.chargesEnabled} />
              <EnabledBadge label="Payouts" on={status.payoutsEnabled} />
            </dd>
          </div>
        </dl>

        {status.linkedAccountId && (
          <p className="text-brand-meta text-text-muted">
            Linked account:{' '}
            <span className="font-mono text-text-secondary">{status.linkedAccountId}</span>
          </p>
        )}

        {status.requirementsDue.length > 0 && (
          <div>
            <p className="mb-1.5 text-brand-meta font-medium text-text-muted">
              Information still required
            </p>
            <ul className="list-disc space-y-0.5 pl-5 text-brand-ui text-text-secondary">
              {status.requirementsDue.map((req) => (
                <li key={req}>{titleCase(req.replaceAll('.', ' ').replaceAll('_', ' '))}</li>
              ))}
            </ul>
          </div>
        )}

        {canLink && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (linkedAccountId.trim()) link.mutate();
            }}
            className="space-y-3 border-t border-border pt-4"
          >
            <Input
              id="razorpay-linked-account"
              label="Razorpay Linked Account ID"
              placeholder="acc_XXXXXXXXXXXXXX"
              autoComplete="off"
              value={linkedAccountId}
              onChange={(e) => setLinkedAccountId(e.target.value)}
              hint="Create and KYC-verify the Linked Account in your Razorpay dashboard first, then paste its account id here. We never ask for API secrets."
            />
            <Button type="submit" loading={link.isPending} disabled={!linkedAccountId.trim()}>
              <Link2 className="h-4 w-4" /> Link Razorpay account
            </Button>
          </form>
        )}

        <p className="text-brand-meta text-text-muted">
          Payouts are settled via Razorpay Route ({status.country?.toUpperCase()} ·{' '}
          {status.currency?.toUpperCase()}). Razorpay holds the bank details you give them, and we
          never hold API secrets for your account.
        </p>
      </div>
    </Card>
  );
}

/*
  A settlement's statement as a spreadsheet: every booking it pays or deducts, by reference,
  with the fees buyers paid shown apart from anything taken from the organizer, and the totals at
  the end. Built from the statement the API returns for this organization only.
*/
function StatementButton({ payout }: { payout: Payout }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    try {
      const st = await api.payouts.statement(payout.id);
      const rows: CsvCell[][] = st.allocations.map((a) => [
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
      ]);
      rows.push([]);
      rows.push(['Total paid to you', '', '', '', '', '', '', '', '', minorAsDecimal(st.netMinor)]);
      rows.push(['Status', settlementStatusWords(st.status)]);
      if (st.paidAt) rows.push(['Paid on', st.paidAt]);
      if (st.paidReference) rows.push(['Bank reference', st.paidReference]);
      if (st.destination)
        rows.push([
          'Paid into',
          `${st.destination.bankName}, account ending ${st.destination.accountLast4}`,
        ]);
      const csv = toCsv(
        [
          'Booking reference',
          'Event',
          'Confirmed at (UTC)',
          'Tickets',
          `Ticket sales (${st.currency})`,
          'Discount',
          'Your fees',
          'Refunds (your share)',
          'Fees paid by buyers (not deducted)',
          'Paid to you',
        ],
        rows,
      );
      downloadCsv(
        `settlement-${dateOnly(st.createdAt).replace(/\s+/g, '-')}-${st.currency}.csv`,
        csv,
      );
    } catch (e) {
      toast.push(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button variant="ghost" size="sm" loading={busy} onClick={download}>
      Download
    </Button>
  );
}
