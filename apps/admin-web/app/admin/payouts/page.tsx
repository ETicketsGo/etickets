'use client';

import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  api,
  Badge,
  EXTERNAL_PAYOUT_METHOD_LABEL,
  Card,
  DataTable,
  Button,
  ButtonLink,
  Select,
  SearchInput,
  Pagination,
  EmptyState,
  PageHeader,
  money,
  dateOnly,
  type Column,
  type Payout,
} from '@eticketsgo/web-kit';
import { missingDutyNote, useHolds } from '../../../lib/capabilities';
import { SettlementTerms } from './settlement-terms';
import { BankAccounts } from './bank-accounts';
import { OrganizersToPay } from './organizers-to-pay';
import { OwnerAdvancesCard } from '@/components/external-payout';
import { MoneyStatusPill } from '../../../components/money-status';
import { moneyStatusLabel } from '../../../lib/money-status';
import { payoutRowAction } from '../../../lib/payout-row-action';
import { FailPayoutDialog, MarkPaidDialog } from '../../../components/payout-dialogs';

const STATUSES = ['PENDING', 'SCHEDULED', 'PAID', 'FAILED'];
const PAGE_SIZE = 15;

export default function AdminPayouts() {
  const mayExecute = useHolds('PAYOUT_EXECUTE');
  const [confirm, setConfirm] = useState<Payout | null>(null);
  const [failing, setFailing] = useState<Payout | null>(null);
  /** An organizer whose own settlement terms an admin wants to set, picked from a payout row. */
  const [termsFor, setTermsFor] = useState<{ organizationId: string; name: string } | null>(null);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const router = useRouter();

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['admin', 'payouts'],
    queryFn: () => api.admin.payouts(),
  });

  const query = q.trim().toLowerCase();
  const filtered = (data ?? []).filter(
    (p) =>
      (!status || p.status === status) &&
      (!query || (p.organization?.name ?? '').toLowerCase().includes(query)),
  );
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const rows = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const columns: Column<Payout>[] = [
    {
      key: 'org',
      header: 'Organizer',
      render: (p) => (
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium text-text-primary">
            {p.organization?.name ?? p.organizationId.slice(0, 8)}
          </p>
          <p className="text-brand-meta text-text-muted">Raised {dateOnly(p.createdAt)}</p>
        </div>
      ),
    },
    /*
      Each payout in its own currency — they were all printed as rupees. Sorting by amount
      compares minor units across currencies, which only orders rows of the same currency
      meaningfully; the currency column sits beside it for that reason.
    */
    {
      key: 'net',
      numeric: true,
      header: 'Net payout',
      className: 'whitespace-nowrap tabular-nums',
      render: (p) => (
        <div className="space-y-0.5">
          <p className="font-semibold">{money(p.netMinor, p.currency)}</p>
          <p className="text-brand-meta text-text-muted">Gross {money(p.grossMinor, p.currency)}</p>
        </div>
      ),
      sortable: true,
      sortValue: (p) => p.netMinor,
    },
    {
      key: 'status',
      header: 'Status',
      render: (p) => (
        <div className="space-y-1">
          <MoneyStatusPill entity="payout" status={p.status} />
          {/* Why "Mark paid" would be refused, before anyone tries (the API re-checks on pay). */}
          {p.hold ? (
            <p className="max-w-xs text-brand-meta text-status-warning" data-testid="payout-hold">
              {p.hold.message}
            </p>
          ) : null}
        </div>
      ),
    },
    {
      key: 'action',
      header: '',
      mobileLabel: 'Next step',
      /*
        Only an open payout can be marked paid — the API accepts PENDING and SCHEDULED and
        nothing else. Offering the button on a FAILED payout invited a click that could only
        ever come back as an error.
      */
      /*
        The row opens the payout's page, so every control in this cell stops its click there:
        "Mark paid" must open the dialog, not navigate away from it.
      */
      render: (p) => (
        // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
        <div onClick={(e) => e.stopPropagation()} className="space-y-1">
          <RowAction p={p} />
          <div className="text-right">
            <button
              type="button"
              className="text-brand-meta font-medium text-action-primary hover:underline"
              onClick={() =>
                setTermsFor({
                  organizationId: p.organizationId,
                  name: p.organization?.name ?? p.organizationId.slice(0, 8),
                })
              }
            >
              Settlement terms
            </button>
          </div>
        </div>
      ),
    },
  ];

  function RowAction({ p }: { p: Payout }) {
    const action = payoutRowAction(p, mayExecute);
    if (action === 'MISSING_DUTY') {
      return (
        <p className="text-right text-brand-meta text-text-muted">
          {missingDutyNote('mark payouts paid', 'PAYOUT_EXECUTE')}
        </p>
      );
    }
    if (action === 'PAYABLE' || action === 'HELD') {
      return (
        <div className="flex items-center justify-end gap-2">
          {action === 'PAYABLE' ? (
            <Button variant="outline" size="sm" onClick={() => setConfirm(p)}>
              Mark paid
            </Button>
          ) : (
            // The reason is under the status; nothing here suggests it can be paid yet.
            <span className="text-brand-meta font-medium text-status-warning">On hold</span>
          )}
          <Button variant="ghost" size="sm" onClick={() => setFailing(p)}>
            Failed
          </Button>
        </div>
      );
    }
    if (action === 'PAID') {
      return (
        <div className="text-right">
          <p className="text-brand-meta text-text-secondary">Paid {dateOnly(p.paidAt)}</p>
          {/* Founder-operated: the verifier also recorded the payment (audited, alerted). */}
          {p.soleOperator ? (
            <p className="mt-0.5" data-testid="payout-sole-operator">
              <Badge tone="warning">Sole operator</Badge>
            </p>
          ) : null}
          {/* Recorded from a payment already made outside the console (UPI, PhonePe, bank). */}
          {p.origin === 'EXTERNAL' ? (
            <p className="mt-0.5" data-testid="payout-paid-outside">
              <Badge tone="info">
                Paid outside
                {p.external ? ` · ${EXTERNAL_PAYOUT_METHOD_LABEL[p.external.method]}` : ''}
              </Badge>
            </p>
          ) : null}
          {/* The reference is what reconciles this row to a bank statement. */}
          {p.paidReference ? (
            <p className="text-brand-meta text-text-muted">{p.paidReference}</p>
          ) : null}
          {mayExecute ? (
            <button
              type="button"
              className="text-brand-meta text-action-primary hover:underline"
              onClick={() => setFailing(p)}
            >
              Returned by bank
            </button>
          ) : null}
        </div>
      );
    }
    if (action === 'FAILED') {
      return (
        <span className="text-brand-meta text-status-error">{p.failureReason ?? 'Failed'}</span>
      );
    }
    return <span className="text-text-muted">—</span>;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        action={
          <div className="flex flex-wrap gap-2">
            <ButtonLink href="/admin/payouts/payment-model-requests" variant="outline">
              Payment model requests
            </ButtonLink>
            <ButtonLink href="/admin/payouts/overview" variant="outline">
              Finance overview
            </ButtonLink>
          </div>
        }
        title="Payouts"
        description="Pay organizers here: prepare the payout, transfer it from the platform's bank, then record the transfer with the bank's reference. Nothing is sent automatically. The bank account must be verified first; where the provider has not settled yet, the Super Admin may pay from company funds."
      />

      <OrganizersToPay />
      <OwnerAdvancesCard />

      <Card
        title="Payouts"
        action={<Badge tone="neutral">{filtered.length.toLocaleString()} matching</Badge>}
      >
        <div className="mb-4 grid gap-3 grid-cols-1 sm:grid-cols-[minmax(0,1fr)_220px]">
          <SearchInput
            value={q}
            onChange={(v) => {
              setQ(v);
              setPage(1);
            }}
            placeholder="Search organizer…"
          />
          <Select
            aria-label="Status filter"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
          >
            <option value="">Every status</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {moneyStatusLabel('payout', s)}
              </option>
            ))}
          </Select>
        </div>
        <DataTable
          caption="Payouts"
          density="compact"
          mobile="cards"
          columns={columns}
          rows={rows}
          loading={isLoading}
          error={isError ? "We couldn't load this. Please try again." : undefined}
          onRetry={() => refetch()}
          empty={<EmptyState title="No payouts match these filters" />}
          rowKey={(p) => p.id}
          onRowClick={(p) => router.push(`/admin/payouts/${p.id}`)}
        />
        {!isLoading && !isError && totalPages > 1 && (
          <div className="mt-4">
            <Pagination page={page} totalPages={totalPages} onChange={setPage} />
          </div>
        )}
      </Card>

      {/*
        The payout list leads: it is the work. Terms and bank accounts are the configuration
        behind it and sit below, still one scroll away, and "Settlement terms" on a row still
        opens that organizer's terms here.
      */}
      <SettlementTerms openFor={termsFor} onOpenHandled={() => setTermsFor(null)} />

      <BankAccounts />

      <MarkPaidDialog payout={confirm} onClose={() => setConfirm(null)} />
      <FailPayoutDialog payout={failing} onClose={() => setFailing(null)} />
    </div>
  );
}
