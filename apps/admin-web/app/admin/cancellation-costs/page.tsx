'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams, useRouter } from 'next/navigation';
import { Suspense, useState } from 'react';
import {
  api,
  Button,
  Card,
  DataTable,
  Dialog,
  EmptyState,
  ErrorState,
  Input,
  PageHeader,
  Pagination,
  Select,
  Skeleton,
  Textarea,
  dateOnly,
  errorMessage,
  money,
  useToast,
  type CancellationCostBearer,
  type CancellationCostRow,
  type CancellationCostStatus,
  type Column,
} from '@eticketsgo/web-kit';
import { StatusBadge } from '@/components/status-badge';
import { missingDutyNote, useHolds } from '../../../lib/capabilities';
import { majorToMinor } from '../../../lib/billing';
import {
  BEARER_WORDS,
  RESPONSIBILITY_WORDS,
  STATUS_BADGE,
  STATUS_WORDS,
  actionsFor,
  effectNote,
  reasonOk,
  type CostAction,
} from '../../../lib/cancellation-costs';

const STATUSES: CancellationCostStatus[] = ['UNDECIDED', 'PENDING', 'CHARGED', 'ABSORBED'];
const PAGE_SIZE = 20;

/**
 * Cancellation processing costs: the fee Razorpay or Stripe keeps on each refund of a cancelled
 * show, and who bears it (owner rules 2026-12-13): the organizer when they cancelled or an admin
 * cancelled because of them, ETicketsGo when an admin cancelled because of the platform, and
 * otherwise whoever an admin chose.
 *
 * ── WHAT NEEDS SOMEBODY HERE ───────────────────────────────────────────────────────
 * - UNDECIDED: the cancellation recorded no decision (one made before decisions existed). The
 *   organizer's payout is held over it until somebody chooses who pays.
 * - PENDING: the provider has not stated its fee yet. When the organizer pays it, their payout is
 *   held until the fee is known; enter it from the provider dashboard if it never comes.
 * Every action takes a reason, a fresh second factor and the FINANCE_RESOLVE duty, is in the audit
 * log, and works once. Somebody who belongs to the organization cannot settle its cost.
 */
function CancellationCosts() {
  const qc = useQueryClient();
  const toast = useToast();
  const router = useRouter();
  const params = useSearchParams();
  const mayResolve = useHolds('FINANCE_RESOLVE');
  const status = (params.get('status') ?? '') as CancellationCostStatus | '';
  const currency = params.get('currency') ?? '';
  const organizationId = params.get('organizationId') ?? '';
  const [page, setPage] = useState(1);
  const [acting, setActing] = useState<{ row: CancellationCostRow; action: CostAction } | null>(
    null,
  );
  const [reason, setReason] = useState('');
  const [bearer, setBearer] = useState<CancellationCostBearer | ''>('');
  const [fee, setFee] = useState('');
  const [evidenceRef, setEvidenceRef] = useState('');

  const query = {
    status: status || undefined,
    currency: currency || undefined,
    organizationId: organizationId || undefined,
    page,
    pageSize: PAGE_SIZE,
  };
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['admin', 'cancellation-costs', query],
    queryFn: () => api.admin.cancellationCosts.list(query),
  });

  const setFilter = (key: string, value: string) => {
    const next = new URLSearchParams(params.toString());
    if (value) next.set(key, value);
    else next.delete(key);
    setPage(1);
    router.replace(`/admin/cancellation-costs${next.toString() ? `?${next}` : ''}`);
  };

  const close = () => {
    setActing(null);
    setReason('');
    setBearer('');
    setFee('');
    setEvidenceRef('');
  };

  const act = useMutation({
    mutationFn: async () => {
      if (!acting) throw new Error('Nothing selected.');
      const { row, action } = acting;
      if (action === 'decide') {
        return api.admin.cancellationCosts.decide(row.id, {
          costBearer: bearer as CancellationCostBearer,
          reason: reason.trim(),
        });
      }
      if (action === 'enterFee') {
        return api.admin.cancellationCosts.enterFee(row.id, {
          amountMinor: majorToMinor(fee, row.currency) ?? -1,
          evidenceRef: evidenceRef.trim(),
          reason: reason.trim(),
        });
      }
      return api.admin.cancellationCosts.waive(row.id, { reason: reason.trim() });
    },
    onSuccess: (row) => {
      toast.push(`Saved. This cost is now: ${STATUS_WORDS[row.status].toLowerCase()}.`, 'success');
      close();
      void qc.invalidateQueries({ queryKey: ['admin', 'cancellation-costs'] });
    },
    onError: (e) => {
      // Settled by somebody else meanwhile, or refused: say why and show the current state.
      toast.push(errorMessage(e), 'error');
      void qc.invalidateQueries({ queryKey: ['admin', 'cancellation-costs'] });
    },
  });

  const feeMinor = acting ? majorToMinor(fee, acting.row.currency) : null;
  const canSubmit =
    !!acting &&
    reasonOk(reason) &&
    (acting.action !== 'decide' || bearer !== '') &&
    (acting.action !== 'enterFee' ||
      (feeMinor !== null &&
        feeMinor <= (acting.row.payment?.amountMinor ?? Infinity) &&
        evidenceRef.trim().length >= 3));

  const columns: Column<CancellationCostRow>[] = [
    {
      key: 'who',
      header: 'Organizer and show',
      render: (r) => (
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium text-text-primary">
            {r.organization?.name ?? r.organizationId.slice(0, 8)}
          </p>
          <p className="text-brand-meta text-text-secondary">
            {r.booking?.event?.title ?? 'Event'}
            {r.booking?.eventSession?.startsAt
              ? ` · ${dateOnly(r.booking.eventSession.startsAt)}`
              : ''}
          </p>
          <p className="text-brand-meta text-text-muted">
            Booking {r.booking?.reference ?? r.booking?.id.slice(0, 8)} ·{' '}
            {r.payment?.provider ?? 'provider'} {r.payment?.providerRef ?? ''}
          </p>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (r) => (
        <div className="space-y-1">
          <StatusBadge status={STATUS_BADGE[r.status]} label={STATUS_WORDS[r.status]} />
          <p className="text-brand-meta text-text-secondary">
            Pays: {r.costBearer ? BEARER_WORDS[r.costBearer] : 'not decided'}
          </p>
          {r.holdsBooking ? (
            <p className="text-brand-meta font-medium text-status-warning">Payout held</p>
          ) : null}
        </div>
      ),
    },
    {
      key: 'fee',
      header: 'Processing fee',
      numeric: true,
      render: (r) => (
        <div className="space-y-0.5 text-right">
          <p className="tabular-nums text-text-primary">
            {r.amountMinor === null ? 'Not known yet' : money(r.amountMinor, r.currency)}
          </p>
          {r.payment ? (
            <p className="text-brand-meta text-text-muted">
              on {money(r.payment.amountMinor, r.currency)}
            </p>
          ) : null}
        </div>
      ),
    },
    {
      key: 'why',
      header: 'Cancellation',
      render: (r) => (
        <div className="max-w-xs space-y-0.5">
          <p className="text-text-primary">
            {r.responsibility
              ? RESPONSIBILITY_WORDS[r.responsibility]
              : r.decidedAt
                ? 'Decided later by an admin'
                : 'No decision recorded'}
          </p>
          {r.booking?.eventSession?.cancellationReason ? (
            <p className="text-brand-meta text-text-secondary">
              {r.booking.eventSession.cancellationReason}
            </p>
          ) : null}
          {r.decisionReason ? (
            <p className="text-brand-meta text-text-muted">Decided: {r.decisionReason}</p>
          ) : null}
          {r.resolutionReason ? (
            <p className="text-brand-meta text-text-muted">
              {r.evidenceRef ? `Fee entered (${r.evidenceRef})` : 'Settled'}: {r.resolutionReason}
            </p>
          ) : null}
          <p className="text-brand-meta text-text-muted">{effectNote(r)}</p>
        </div>
      ),
    },
    {
      key: 'act',
      header: '',
      mobileLabel: 'Actions',
      render: (r) => {
        const actions = actionsFor(r);
        if (actions.length === 0) return null;
        if (!mayResolve) {
          return (
            <p className="max-w-[12rem] text-right text-brand-meta text-text-muted">
              {missingDutyNote('settle this cost', 'FINANCE_RESOLVE')}
            </p>
          );
        }
        return (
          <div className="flex flex-col items-end gap-1.5 sm:flex-row sm:justify-end">
            {actions.includes('decide') ? (
              <Button size="sm" onClick={() => setActing({ row: r, action: 'decide' })}>
                Decide who pays
              </Button>
            ) : null}
            {actions.includes('enterFee') ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setActing({ row: r, action: 'enterFee' })}
              >
                Enter fee
              </Button>
            ) : null}
            {actions.includes('waive') ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setActing({ row: r, action: 'waive' })}
              >
                Waive
              </Button>
            ) : null}
          </div>
        );
      },
    },
  ];

  const counts = data?.counts;
  const title =
    acting?.action === 'decide'
      ? 'Who pays this processing fee?'
      : acting?.action === 'enterFee'
        ? "Enter the provider's fee"
        : 'Waive this cost?';

  return (
    <div className="space-y-6">
      <PageHeader
        title="Cancellation costs"
        description="The fee the payment provider keeps on each refund of a cancelled show, and who pays it."
      />

      <Card title="How it is decided">
        <ul className="list-disc space-y-1 pl-5 text-brand-ui text-text-secondary">
          <li>Buyers always get everything back when a show or event is cancelled.</li>
          <li>
            The organizer pays the provider&apos;s fee when they cancelled, or when an admin
            cancelled because of them.
          </li>
          <li>ETicketsGo pays it when an admin cancelled because of ETicketsGo.</li>
          <li>Otherwise an admin chooses, with a reason. Each cost is charged once at most.</li>
        </ul>
      </Card>

      {counts ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="cost-counts">
          {STATUSES.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setFilter('status', status === s ? '' : s)}
              aria-pressed={status === s}
              className={`rounded-lg border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                status === s
                  ? 'border-action-primary bg-background-subtle'
                  : 'border-border bg-background-surface hover:bg-background-subtle'
              }`}
            >
              <span className="block font-brand-text text-brand-figure tabular-nums text-text-primary">
                {counts[s]}
              </span>
              <span className="text-brand-meta text-text-secondary">{STATUS_WORDS[s]}</span>
            </button>
          ))}
        </div>
      ) : null}

      <Card>
        <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Select
            label="Status"
            value={status}
            onChange={(e) => setFilter('status', e.target.value)}
          >
            <option value="">Every status</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_WORDS[s]}
              </option>
            ))}
          </Select>
          <Select
            label="Currency"
            value={currency}
            onChange={(e) => setFilter('currency', e.target.value)}
          >
            <option value="">Every currency</option>
            <option value="INR">INR</option>
            <option value="USD">USD</option>
            <option value="CAD">CAD</option>
          </Select>
          {organizationId ? (
            <div className="flex items-end">
              <Button variant="outline" onClick={() => setFilter('organizationId', '')}>
                Show every organizer
              </Button>
            </div>
          ) : null}
        </div>

        {isLoading ? (
          <Skeleton className="h-40 w-full" />
        ) : isError ? (
          <ErrorState message="Could not load the costs." onRetry={() => void refetch()} />
        ) : data && data.data.length > 0 ? (
          <>
            <DataTable columns={columns} rows={data.data} rowKey={(r) => r.id} mobile="cards" />
            {data.meta.totalPages > 1 ? (
              <Pagination page={page} totalPages={data.meta.totalPages} onChange={setPage} />
            ) : null}
          </>
        ) : (
          <EmptyState
            title="Nothing here"
            hint={
              status
                ? 'No cancellation cost has this status.'
                : 'No cancelled show has had a paid refund complete yet.'
            }
          />
        )}
      </Card>

      <Dialog
        open={!!acting}
        onClose={close}
        title={title}
        footer={
          <>
            <Button variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button loading={act.isPending} disabled={!canSubmit} onClick={() => act.mutate()}>
              {acting?.action === 'decide'
                ? 'Save decision'
                : acting?.action === 'enterFee'
                  ? 'Save fee'
                  : 'Waive'}
            </Button>
          </>
        }
      >
        {acting ? (
          <div className="space-y-4">
            <p className="text-brand-ui text-text-secondary">
              {acting.row.organization?.name} · {acting.row.booking?.event?.title} · booking{' '}
              {acting.row.booking?.reference ?? acting.row.booking?.id.slice(0, 8)}
              {acting.row.amountMinor !== null
                ? ` · fee ${money(acting.row.amountMinor, acting.row.currency)}`
                : ''}
            </p>
            {acting.action === 'decide' ? (
              <fieldset className="space-y-2">
                <legend className="mb-1 text-brand-ui font-medium text-text-primary">
                  Who pays it?
                </legend>
                {(['ORGANIZER', 'PLATFORM'] as const).map((b) => (
                  <label key={b} className="flex items-start gap-2 text-brand-ui text-text-primary">
                    <input
                      type="radio"
                      name="cost-bearer"
                      value={b}
                      checked={bearer === b}
                      onChange={() => setBearer(b)}
                      className="mt-1"
                    />
                    <span>
                      {BEARER_WORDS[b]}
                      <span className="block text-brand-meta text-text-muted">
                        {b === 'ORGANIZER'
                          ? "Taken off the organizer's payouts, once."
                          : "ETicketsGo's own cost. The organizer is not charged."}
                      </span>
                    </span>
                  </label>
                ))}
              </fieldset>
            ) : null}
            {acting.action === 'enterFee' ? (
              <>
                <Input
                  label={`Fee the provider kept (${acting.row.currency}), tax included`}
                  value={fee}
                  inputMode="decimal"
                  placeholder="2.36"
                  error={
                    fee && feeMinor === null
                      ? 'Type an amount like 2.36.'
                      : feeMinor !== null &&
                          acting.row.payment &&
                          feeMinor > acting.row.payment.amountMinor
                        ? 'The fee cannot be more than the payment.'
                        : undefined
                  }
                  onChange={(e) => setFee(e.target.value)}
                />
                <Input
                  label="Where you read it"
                  value={evidenceRef}
                  maxLength={200}
                  placeholder="Razorpay dashboard, payment pay_ABC, fee line"
                  onChange={(e) => setEvidenceRef(e.target.value)}
                />
              </>
            ) : null}
            {acting.action === 'waive' ? (
              <p className="text-brand-ui text-text-secondary">
                ETicketsGo pays this processing fee. The organizer is not charged and their payout
                is no longer held over it. This cannot be undone.
              </p>
            ) : null}
            <Textarea
              label="Why"
              value={reason}
              maxLength={500}
              rows={3}
              hint="At least 10 characters. Stored in the audit log with your name."
              onChange={(e) => setReason(e.target.value)}
            />
            <p className="text-brand-meta text-text-muted">
              You will be asked for a fresh code from your authenticator. This can be done once.
            </p>
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}

export default function CancellationCostsPage() {
  // useSearchParams needs a Suspense boundary in the app router.
  return (
    <Suspense fallback={<Skeleton className="h-40 w-full" />}>
      <CancellationCosts />
    </Suspense>
  );
}
