'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  ApiRequestError,
  api,
  Button,
  Card,
  Input,
  money,
  Textarea,
  useToast,
  type ProcessingFeeMarket,
} from '@eticketsgo/web-kit';
import { useHolds } from '@/lib/capabilities';
import {
  bpsText,
  exampleFee,
  fixedField,
  parseFixed,
  parsePercent,
  providerText,
  rateText,
} from '@/lib/processing-fees';

/** Why a save failed, in the server's own words when it gave some. ASCII only. */
function saveFailure(err: unknown): string {
  if (!(err instanceof ApiRequestError)) {
    return 'Could not save: the server could not be reached. Nothing was changed.';
  }
  if (err.status === undefined || err.status >= 500) {
    return 'Could not save: something went wrong on our side. Nothing was changed.';
  }
  if (err.code === 'MFA_STEP_UP_REQUIRED') return 'Confirm it is you first. Nothing was changed.';
  if (err.status === 403) {
    return 'Could not save: changing the processing fee needs the Platform configuration and Fee schedule approve duties.';
  }
  return err.message || 'Could not save. Nothing was changed.';
}

/**
 * The payment processing fee buyers pay, per market: a percentage plus an optional fixed amount,
 * charged once per booking. Shown on the Booking fees page beside the bands.
 *
 * Reading needs the read duty (the page already checks). Changing needs Platform configuration
 * AND Fee schedule approve, a fresh second factor (the step-up dialog opens by itself) and a
 * reason; every change is kept in the history below. New bookings only: a booking keeps the fee
 * it was charged.
 */
export function ProcessingFeeCard() {
  const mayConfigure = useHolds('PLATFORM_CONFIG');
  const mayApprove = useHolds('FEE_SCHEDULE_APPROVE');
  const mayChange = mayConfigure && mayApprove;
  const q = useQuery({
    queryKey: ['admin', 'processing-fees'],
    queryFn: () => api.admin.processingFees.list(),
  });

  return (
    <Card title="Payment processing fee">
      <p className="mb-4 text-brand-ui text-text-secondary">
        What the buyer pays for payment processing, per market: a percentage of the tickets plus the
        booking fee, and an optional fixed amount, charged once per booking (never per ticket). Free
        bookings pay nothing. A waived booking fee does not waive this fee. A change applies to new
        bookings only.
      </p>
      {q.isLoading && <p className="text-brand-ui text-text-secondary">Loading...</p>}
      {q.isError && (
        <p className="text-brand-ui text-status-error">Could not load the processing fees.</p>
      )}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {(q.data?.markets ?? []).map((m) => (
          <MarketBlock key={m.currency} m={m} mayChange={mayChange} />
        ))}
      </div>
    </Card>
  );
}

function MarketBlock({ m, mayChange }: { m: ProcessingFeeMarket; mayChange: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [percent, setPercent] = useState(bpsText(m.percentBps));
  const [fixed, setFixed] = useState(fixedField(m.fixedMinor, m.currency));
  const [reason, setReason] = useState('');

  const percentBps = parsePercent(percent);
  const fixedMinor = parseFixed(fixed, m.currency);
  const reasonOk = reason.trim().length >= 10;
  const unchanged = percentBps === m.percentBps && fixedMinor === m.fixedMinor;
  const valid = percentBps !== null && fixedMinor !== null && reasonOk && !unchanged;

  const save = useMutation({
    mutationFn: () =>
      api.admin.processingFees.update(m.currency, {
        percentBps: percentBps!,
        fixedMinor: fixedMinor!,
        reason: reason.trim(),
        expected: { percentBps: m.percentBps, fixedMinor: m.fixedMinor },
      }),
    onSuccess: (next) => {
      toast.push(
        `${m.market} processing fee is now ${rateText(next.percentBps, next.fixedMinor, m.currency)}, for new bookings.`,
        'success',
      );
      setEditing(false);
      setReason('');
      void qc.invalidateQueries({ queryKey: ['admin', 'processing-fees'] });
    },
    onError: (err) => toast.push(saveFailure(err), 'error'),
  });

  // A worked example on a 10.00 x 1 order (tickets + booking fee), in this currency.
  const sampleBase = 1_000;
  const preview =
    percentBps !== null && fixedMinor !== null
      ? exampleFee(sampleBase, percentBps, fixedMinor)
      : null;

  return (
    <section
      aria-label={`${m.market} processing fee`}
      className="space-y-3 rounded-md border border-border-subtle p-4"
      data-testid={`processing-fee-${m.currency}`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-brand-ui font-semibold text-text-primary">
          {m.market} ({m.currency})
        </h3>
        <span className="text-brand-title font-semibold text-text-primary" data-testid="rate">
          {rateText(m.percentBps, m.fixedMinor, m.currency)}
        </span>
      </div>
      <p className="text-brand-meta text-text-muted">
        {m.configured
          ? `Set ${m.updatedAt ? new Date(m.updatedAt).toLocaleString() : ''}${m.updatedByName ? ` by ${m.updatedByName}` : ''}.`
          : 'Not set yet: the default 2% applies.'}{' '}
        {providerText(m.provider, m.currency)}
      </p>
      {m.taxOnFeesActive && (
        <p
          role="note"
          className="rounded-md border border-status-warning/30 bg-tint-warning p-3 text-brand-meta text-text-primary"
        >
          Tax on platform fees (GST) is active in this market, so buyers pay it on top of this fee.
          The rate is not lowered automatically: confirm the tax treatment before changing it.
        </p>
      )}

      {mayChange && !editing && (
        <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>
          Change {m.market} processing fee
        </Button>
      )}

      {mayChange && editing && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Input
              label="Percentage (%)"
              inputMode="decimal"
              value={percent}
              onChange={(e) => setPercent(e.target.value)}
              error={percentBps === null ? 'Enter 0 to 10, at most two decimals.' : undefined}
              hint="Of the tickets after discount plus the booking fee."
            />
            <Input
              label={`Fixed amount per booking (${m.currency})`}
              inputMode="decimal"
              value={fixed}
              placeholder="0.00"
              onChange={(e) => setFixed(e.target.value)}
              error={fixedMinor === null ? 'Enter an amount from 0 to 10.00.' : undefined}
              hint="Optional. Charged once per booking, never per ticket."
            />
          </div>
          <Textarea
            label="Reason (kept in the history)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            error={reason && !reasonOk ? 'At least 10 characters.' : undefined}
            rows={2}
          />
          {preview !== null && (
            <p className="text-brand-meta text-text-secondary" data-testid="example">
              Example: on {money(sampleBase, m.currency)} of tickets plus booking fee the buyer
              would pay {money(preview, m.currency)} for processing (now{' '}
              {money(exampleFee(sampleBase, m.percentBps, m.fixedMinor), m.currency)}). Rounded to
              the nearest {m.currency === 'INR' ? 'paisa' : 'cent'}, half up.
            </p>
          )}
          {unchanged && percentBps !== null && (
            <p className="text-brand-meta text-text-muted">That is the current fee.</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={!valid || save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? 'Saving...' : 'Save for new bookings'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setEditing(false);
                setPercent(bpsText(m.percentBps));
                setFixed(fixedField(m.fixedMinor, m.currency));
                setReason('');
              }}
            >
              Cancel
            </Button>
          </div>
          <p className="text-brand-meta text-text-muted">
            Saving asks you to confirm it is you. Bookings already made keep the fee they were
            charged.
          </p>
        </div>
      )}

      {m.history.length > 0 && (
        <details className="text-brand-meta text-text-secondary">
          <summary className="cursor-pointer">History ({m.history.length})</summary>
          <ul className="mt-2 space-y-2">
            {m.history.map((h) => (
              <li key={h.id} data-testid="history-row">
                <span className="font-medium text-text-primary">
                  {h.oldPercentBps === null
                    ? rateText(h.newPercentBps, h.newFixedMinor, m.currency)
                    : `${rateText(h.oldPercentBps, h.oldFixedMinor ?? 0, m.currency)} -> ${rateText(h.newPercentBps, h.newFixedMinor, m.currency)}`}
                </span>
                <br />
                {new Date(h.createdAt).toLocaleString()} by{' '}
                {h.actorName ?? (h.actorUserId ? h.actorUserId : 'the system (deploy)')}: {h.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
