'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { CheckCircle2, ExternalLink, Undo2, XCircle } from 'lucide-react';
import {
  api,
  Button,
  Card,
  DataTable,
  Dialog,
  ErrorState,
  PageHeader,
  Skeleton,
  StatusBadge,
  money,
  dateOnly,
  useToast,
  errorMessage,
  type Column,
  type OrganizationRefundRow,
} from '@eticketsgo/web-kit';
import { useOrg } from '@/components/org-context';
import { RefundAllForEvent } from '@/components/refunds/refund-all-for-event';
import { isForbidden } from '@/lib/org-permissions';

const FILTERS = ['REQUESTED', 'PROCESSING', 'COMPLETED', 'REJECTED', 'FAILED'] as const;

// useSearchParams() requires a Suspense boundary during static generation.
export default function RefundsPage() {
  return (
    <Suspense fallback={<Skeleton className="h-40 w-full" />}>
      <Refunds />
    </Suspense>
  );
}

function Refunds() {
  const { activeOrg, can } = useOrg();
  /*
    One event's refunds, when arriving from that event's Bookings page ("1 refund request is
    waiting"). Without it the organizer landed on every event's requests and had to find theirs.
  */
  const eventId = useSearchParams().get('event') ?? undefined;
  const qc = useQueryClient();
  const toast = useToast();
  const [status, setStatus] = useState<string>('REQUESTED');
  const [page, setPage] = useState(1);
  /** The refund awaiting confirmation, and which way. Money leaving needs a deliberate act. */
  const [pending, setPending] = useState<{
    row: OrganizationRefundRow;
    decision: 'APPROVE' | 'REJECT';
  } | null>(null);

  /*
    Refund rows carry buyer names, emails and amounts, so the API gives them to owners and
    managers only. Check-in staff were sent the request anyway and shown "We couldn't load
    refunds. Please try again." — a retry that can never work (found by QA). The list is not
    requested for them, and the page says why.
  */
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['org-refunds', activeOrg.id, status, page, eventId],
    queryFn: () => api.organizations.refunds(activeOrg.id, { status, page, pageSize: 20, eventId }),
    enabled: can.financials,
  });
  const refusedForRole = !can.financials || isForbidden(error);

  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: 'APPROVE' | 'REJECT' }) =>
      api.refunds.process(id, decision),
    onSuccess: (_r, vars) => {
      toast.push(
        vars.decision === 'APPROVE'
          ? 'Refund approved. The money is on its way back and a credit note has been issued.'
          : 'Refund declined.',
        'success',
      );
      qc.invalidateQueries({ queryKey: ['org-refunds', activeOrg.id] });
      qc.invalidateQueries({ queryKey: ['receipts', activeOrg.id] });
      setPending(null);
    },
    onError: (e) => {
      toast.push(errorMessage(e), 'error');
      setPending(null);
      /*
        Refreshed on failure too. The server has already moved a failed refund on (to FAILED), and
        the row used to stay REQUESTED with live Refund/Decline buttons until a reload — found by QA.
      */
      qc.invalidateQueries({ queryKey: ['org-refunds', activeOrg.id] });
    },
  });

  const columns: Column<OrganizationRefundRow>[] = [
    { key: 'requested', header: 'Requested', render: (r) => dateOnly(r.createdAt) },
    {
      key: 'customer',
      header: 'Customer',
      render: (r) => (
        <div>
          <div>{r.booking?.buyerName ?? r.booking?.buyerEmail ?? '—'}</div>
          <div className="text-brand-meta text-text-muted">
            {r.booking?.reference ?? r.bookingId}
          </div>
        </div>
      ),
    },
    {
      key: 'event',
      header: 'Event',
      render: (r) => r.booking?.event?.title ?? '—',
    },
    {
      key: 'amount',
      numeric: true,
      header: 'Amount',
      render: (r) => (
        <div className="tabular-nums">
          <div className="font-medium">{money(r.amountMinor, r.booking?.currency ?? 'INR')}</div>
          {r.booking && r.amountMinor < r.booking.totalMinor ? (
            <div className="text-brand-meta text-text-muted">
              of {money(r.booking.totalMinor, r.booking.currency)}
            </div>
          ) : null}
        </div>
      ),
    },
    {
      key: 'reason',
      header: 'Reason',
      render: (r) => <span className="text-brand-meta">{r.reason}</span>,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
    {
      key: 'document',
      header: 'Credit note',
      render: (r) =>
        r.creditNote ? (
          <button
            type="button"
            onClick={() =>
              api.receipts
                .openHtml(r.creditNote!.id)
                .catch((e) => toast.push(errorMessage(e), 'error'))
            }
            className="inline-flex items-center gap-1 text-brand-meta text-action-primary hover:underline"
          >
            {r.creditNote.number} <ExternalLink className="h-3.5 w-3.5" />
          </button>
        ) : (
          <span className="text-brand-meta text-text-muted">—</span>
        ),
    },
    {
      key: 'actions',
      header: '',
      render: (r) =>
        r.status !== 'REQUESTED' ? null : !can.ownerActions ? (
          /*
            Said rather than left blank. The API lets only the owner send money back or close a
            request, and a manager looking at a waiting one should know who can act on it.
          */
          <span className="text-brand-meta text-text-muted">
            Only the owner can refund or decline
          </span>
        ) : (
          <div className="flex gap-2">
            <Button size="sm" onClick={() => setPending({ row: r, decision: 'APPROVE' })}>
              <CheckCircle2 className="mr-1 h-4 w-4" />
              Refund
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setPending({ row: r, decision: 'REJECT' })}
            >
              <XCircle className="mr-1 h-4 w-4" />
              Decline
            </Button>
          </div>
        ),
    },
  ];

  const totalPages = data ? Math.max(1, data.meta.totalPages) : 1;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Refunds"
        description="Requests from your customers. Approving one sends the money back through the original payment method."
      />

      {eventId ? (
        <p className="flex flex-wrap items-center gap-2 text-brand-ui text-text-secondary">
          Showing one event&apos;s refunds
          {data?.data[0]?.booking?.event?.title ? `: ${data.data[0].booking.event.title}` : ''}.
          <Link
            href="/organizer/refunds"
            className="font-medium text-action-primary underline underline-offset-2"
          >
            Show all events
          </Link>
        </p>
      ) : null}

      {/* One event's waiting requests, all at once: what a cancelled event leaves behind. */}
      {eventId && can.ownerActions && status === 'REQUESTED' ? (
        <RefundAllForEvent organizationId={activeOrg.id} eventId={eventId} />
      ) : null}

      <div className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <button
            key={f}
            onClick={() => {
              setPage(1);
              setStatus(f);
            }}
            className={`rounded-full border px-3 py-1 text-brand-meta transition ${
              status === f
                ? 'border-action-primary bg-action-primary/10 text-text-primary'
                : 'border-border text-text-secondary hover:border-action-primary/40'
            }`}
          >
            {f.charAt(0) + f.slice(1).toLowerCase()}
          </button>
        ))}
      </div>

      {refusedForRole ? (
        <Card>
          <p className="text-brand-ui text-text-secondary">
            Refunds show buyers’ details and amounts, so only owners and managers can see them.
          </p>
        </Card>
      ) : isError ? (
        <ErrorState
          message="We couldn't load refunds. Please try again."
          onRetry={() => refetch()}
        />
      ) : isLoading || !data ? (
        <Skeleton className="h-64 w-full" />
      ) : data.data.length === 0 ? (
        <Card>
          <div className="flex flex-col items-center gap-2 py-10 text-center">
            <Undo2 className="h-8 w-8 text-text-muted" />
            <p className="text-text-primary">No {status.toLowerCase()} refunds.</p>
            <p className="max-w-md text-brand-meta text-text-secondary">
              When a customer asks for their money back, the request appears here for you to approve
              or decline.
            </p>
          </div>
        </Card>
      ) : (
        <>
          <DataTable columns={columns} rows={data.data} rowKey={(r) => r.id} />
          {totalPages > 1 ? (
            <div className="flex items-center justify-between text-brand-meta text-text-secondary">
              <span>
                Page {data.meta.page} of {totalPages} · {data.meta.total} requests
              </span>
              <div className="flex gap-2">
                <button
                  className="rounded-md border border-border px-3 py-1 disabled:opacity-40"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => p - 1)}
                >
                  Previous
                </button>
                <button
                  className="rounded-md border border-border px-3 py-1 disabled:opacity-40"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}

      {/*
        Refunding is irreversible and moves real money, so it is confirmed with the amount and
        the customer named — never a one-click action buried in a table row.
      */}
      <Dialog
        open={pending !== null}
        onClose={() => setPending(null)}
        title={pending?.decision === 'APPROVE' ? 'Refund this booking?' : 'Decline this request?'}
      >
        {pending ? (
          <div className="space-y-4">
            {pending.decision === 'APPROVE' ? (
              <p className="text-brand-body text-text-secondary">
                {money(pending.row.amountMinor, pending.row.booking?.currency ?? 'INR')} will be
                returned to{' '}
                <strong className="text-text-primary">
                  {pending.row.booking?.buyerName ??
                    pending.row.booking?.buyerEmail ??
                    'the customer'}
                </strong>{' '}
                through their original payment method. Their tickets are voided and a credit note is
                issued. This cannot be undone.
              </p>
            ) : (
              <p className="text-brand-body text-text-secondary">
                The request is closed and no money moves. Your customer keeps their tickets.
              </p>
            )}
            <div className="rounded-md border border-border bg-background-subtle px-3 py-2 text-brand-meta">
              <div className="text-text-muted">Their reason</div>
              <div className="text-text-primary">{pending.row.reason}</div>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setPending(null)}>
                Cancel
              </Button>
              <Button
                loading={decide.isPending}
                onClick={() => decide.mutate({ id: pending.row.id, decision: pending.decision })}
              >
                {pending.decision === 'APPROVE' ? 'Refund now' : 'Decline request'}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}
