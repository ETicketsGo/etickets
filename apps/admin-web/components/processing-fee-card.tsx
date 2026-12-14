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
  costRecoveryExample,
  exampleFee,
  fixedField,
  parseFixed,
  parsePercent,
  parseTaxPercent,
  providerRatesText,
  providerText,
  rateText,
  type ProviderRatesView,
} from '@/lib/processing-fees';

type Mode = 'FLAT' | 'COST_RECOVERY';

/** What a market charges now, in one line. */
function currentText(m: ProcessingFeeMarket): string {
  if (m.mode === 'COST_RECOVERY' && m.providerRates) {
    return `At cost: ${providerRatesText(m.providerRates, m.currency)}`;
  }
  return rateText(m.percentBps, m.fixedMinor, m.currency);
}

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
        What the buyer pays for payment processing, per market. Flat: a percentage of the tickets
        plus the booking fee, and an optional fixed amount, once per booking. At cost (cost
        recovery): exactly what the payment provider charges on the total the buyer pays, this fee
        included, and nothing more. Free bookings pay nothing. A waived booking fee does not waive
        this fee. A change applies to new bookings only.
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
  const currentMode: Mode = m.mode === 'COST_RECOVERY' ? 'COST_RECOVERY' : 'FLAT';
  const currentProvider: ProviderRatesView = m.providerRates ?? {
    percentBps: m.provider.percentBps,
    fixedMinor: m.provider.fixedMinor,
    taxOnFeeBps: m.provider.taxOnFeeBps,
  };
  const [mode, setMode] = useState<Mode>(currentMode);
  const [pPercent, setPPercent] = useState(bpsText(currentProvider.percentBps));
  const [pFixed, setPFixed] = useState(fixedField(currentProvider.fixedMinor, m.currency));
  const [pTax, setPTax] = useState(bpsText(currentProvider.taxOnFeeBps));

  const percentBps = parsePercent(percent);
  const fixedMinor = parseFixed(fixed, m.currency);
  const pPercentBps = parsePercent(pPercent);
  const pFixedMinor = parseFixed(pFixed, m.currency);
  const pTaxBps = parseTaxPercent(pTax);
  const providerOk = pPercentBps !== null && pFixedMinor !== null && pTaxBps !== null;
  const nextProvider: ProviderRatesView | null = providerOk
    ? { percentBps: pPercentBps!, fixedMinor: pFixedMinor!, taxOnFeeBps: pTaxBps! }
    : null;
  const reasonOk = reason.trim().length >= 10;
  const unchanged =
    percentBps === m.percentBps &&
    fixedMinor === m.fixedMinor &&
    mode === currentMode &&
    nextProvider !== null &&
    nextProvider.percentBps === currentProvider.percentBps &&
    nextProvider.fixedMinor === currentProvider.fixedMinor &&
    nextProvider.taxOnFeeBps === currentProvider.taxOnFeeBps;
  const valid = percentBps !== null && fixedMinor !== null && providerOk && reasonOk && !unchanged;

  const save = useMutation({
    mutationFn: () =>
      api.admin.processingFees.update(m.currency, {
        percentBps: percentBps!,
        fixedMinor: fixedMinor!,
        mode,
        provider: nextProvider!,
        reason: reason.trim(),
        expected: {
          percentBps: m.percentBps,
          fixedMinor: m.fixedMinor,
          mode: currentMode,
          provider: currentProvider,
        },
      }),
    onSuccess: (next) => {
      toast.push(
        `${m.market} processing fee is now ${currentText(next).toLowerCase()}, for new bookings.`,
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
  const nowFee =
    currentMode === 'COST_RECOVERY'
      ? costRecoveryExample(sampleBase, currentProvider, m.currency)
      : exampleFee(sampleBase, m.percentBps, m.fixedMinor);
  const preview =
    mode === 'COST_RECOVERY'
      ? nextProvider
        ? costRecoveryExample(sampleBase, nextProvider, m.currency)
        : null
      : percentBps !== null && fixedMinor !== null
        ? exampleFee(sampleBase, percentBps, fixedMinor)
        : null;

  return (
    <section
      aria-label={`${m.market} processing fee`}
      className="space-y-3 rounded-md border border-border p-4"
      data-testid={`processing-fee-${m.currency}`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-brand-ui font-semibold text-text-primary">
          {m.market} ({m.currency})
        </h3>
        <span className="text-brand-title font-semibold text-text-primary" data-testid="rate">
          {currentText(m)}
        </span>
      </div>
      <p className="text-brand-meta text-text-muted">
        {m.configured
          ? `Set ${m.updatedAt ? new Date(m.updatedAt).toLocaleString() : ''}${m.updatedByName ? ` by ${m.updatedByName}` : ''}.`
          : 'Not set yet: the default 2% applies.'}{' '}
        {providerText(m.provider, m.currency)}
      </p>
      <p className="text-brand-meta text-text-secondary" data-testid="mode">
        {currentMode === 'COST_RECOVERY'
          ? `Mode: at cost. Buyers pay the provider's own cost on what they pay. Flat rate kept for switching back: ${rateText(m.percentBps, m.fixedMinor, m.currency)}.`
          : `Mode: flat. Provider rates stored for cost recovery (not in use): ${providerRatesText(currentProvider, m.currency)}.`}
      </p>
      {m.taxOnFeesActive && (
        <p
          role="note"
          className="rounded-md border border-status-warning/30 bg-tint-warning p-3 text-brand-meta text-text-primary"
        >
          Tax on platform fees (GST) is active in this market, so buyers pay it on top of this fee
          (and at cost, that tax is part of the total the provider charges on). Nothing here changes
          by itself: get the tax treatment confirmed by the chartered accountant (CA) before
          changing this market&apos;s rates or mode.
        </p>
      )}

      {mayChange && !editing && (
        <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>
          Change {m.market} processing fee
        </Button>
      )}

      {mayChange && editing && (
        <div className="space-y-3">
          <fieldset className="space-y-1">
            <legend className="text-brand-ui font-medium text-text-primary">Mode</legend>
            {(['FLAT', 'COST_RECOVERY'] as const).map((value) => (
              <label key={value} className="flex items-center gap-2 text-brand-ui">
                <input
                  type="radio"
                  name={`mode-${m.currency}`}
                  value={value}
                  checked={mode === value}
                  onChange={() => setMode(value)}
                />
                {value === 'FLAT'
                  ? 'Flat: the percentage and fixed amount below'
                  : "At cost: the provider's own cost on what the buyer pays"}
              </label>
            ))}
          </fieldset>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Input
              label="Provider percentage (%)"
              inputMode="decimal"
              value={pPercent}
              onChange={(e) => setPPercent(e.target.value)}
              error={pPercentBps === null ? 'Enter 0 to 10, at most two decimals.' : undefined}
              hint="Of the total the buyer pays."
            />
            <Input
              label={`Provider fixed amount (${m.currency})`}
              inputMode="decimal"
              value={pFixed}
              placeholder="0.00"
              onChange={(e) => setPFixed(e.target.value)}
              error={pFixedMinor === null ? 'Enter an amount from 0 to 10.00.' : undefined}
              hint="Per payment."
            />
            <Input
              label="Tax on the provider fee (%)"
              inputMode="decimal"
              value={pTax}
              onChange={(e) => setPTax(e.target.value)}
              error={pTaxBps === null ? 'Enter 0 to 30, at most two decimals.' : undefined}
              hint="India: 18% GST. US: 0."
            />
          </div>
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
              would pay {money(preview, m.currency)} for processing (now {money(nowFee, m.currency)}
              ).{' '}
              {mode === 'COST_RECOVERY'
                ? "That is the provider's cost on the whole payment, this fee included, rounded as the provider rounds it."
                : `Rounded to the nearest ${m.currency === 'INR' ? 'paisa' : 'cent'}, half up.`}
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
                setMode(currentMode);
                setPPercent(bpsText(currentProvider.percentBps));
                setPFixed(fixedField(currentProvider.fixedMinor, m.currency));
                setPTax(bpsText(currentProvider.taxOnFeeBps));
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
                  {h.newMode && h.oldMode !== h.newMode
                    ? `; mode ${h.oldMode ? `${h.oldMode.toLowerCase()} -> ` : ''}${h.newMode.toLowerCase()}`
                    : ''}
                  {h.newProvider &&
                  (!h.oldProvider ||
                    h.oldProvider.percentBps !== h.newProvider.percentBps ||
                    h.oldProvider.fixedMinor !== h.newProvider.fixedMinor ||
                    h.oldProvider.taxOnFeeBps !== h.newProvider.taxOnFeeBps)
                    ? `; provider ${h.oldProvider ? `${providerRatesText(h.oldProvider, m.currency)} -> ` : ''}${providerRatesText(h.newProvider, m.currency)}`
                    : ''}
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
