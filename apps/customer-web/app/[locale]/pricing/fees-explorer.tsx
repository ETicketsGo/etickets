'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import { api, money, type PublicFeeEstimate, type PublicFeeSchedule } from '@eticketsgo/web-kit';
import { MK_FIELD, MK_FOCUS, MK_PANEL } from '@/components/marketing/kit';
import { bandFeeText, bandRangeText, processingRateText, toMinor } from '@/lib/fee-schedule-text';

/** The reader's own choice on this page. Informational only: checkout uses the event's market. */
const STORAGE_KEY = 'etg_fee_market';

type Line = { price: string; qty: number };

/**
 * The market selector, the published schedule and the fee calculator.
 *
 * Every market's schedule arrives from the server render, so the tables are in the HTML for a
 * reader without JavaScript and for search engines; the selector only chooses which one shows.
 * The calculator asks the API (`POST /public/fees/estimate`), which prices with the same code as
 * checkout - nothing is computed here.
 */
export function FeesExplorer({
  schedules,
  initialCountry,
  explicit,
}: {
  schedules: PublicFeeSchedule[];
  initialCountry: string;
  /** The URL named a country: it wins over a remembered choice. */
  explicit: boolean;
}) {
  const [country, setCountry] = useState(initialCountry);
  const groupId = useId();

  useEffect(() => {
    if (explicit) return;
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved && schedules.some((s) => s.country === saved)) setCountry(saved);
    } catch {
      /* storage blocked: the server's default stands */
    }
  }, [explicit, schedules]);

  const choose = (code: string) => {
    setCountry(code);
    try {
      window.localStorage.setItem(STORAGE_KEY, code);
      const url = new URL(window.location.href);
      url.searchParams.set('country', code);
      window.history.replaceState(null, '', url);
    } catch {
      /* the choice still applies for this visit */
    }
  };

  return (
    <div>
      <div
        role="radiogroup"
        aria-label="Show fees for"
        className="inline-flex rounded-brand-control border border-brand-line bg-brand-surface p-1"
      >
        {schedules.map((s) => {
          const on = s.country === country;
          return (
            <button
              key={s.country}
              type="button"
              role="radio"
              aria-checked={on}
              data-testid={`fee-market-${s.country}`}
              onClick={() => choose(s.country)}
              className={`rounded-brand-control px-4 py-2 text-brand-ui font-semibold ${MK_FOCUS} ${
                on
                  ? 'bg-brand-action text-brand-on-action'
                  : 'text-brand-ink-2 hover:text-brand-ink'
              }`}
            >
              {s.countryName} ({s.currency})
            </button>
          );
        })}
      </div>
      <p className="mt-3 text-brand-meta text-brand-ink-3">
        This sets which fees this page shows. At checkout, fees always follow the event&apos;s
        country and currency, wherever you are.
      </p>

      {schedules.map((s) => (
        <section
          key={s.country}
          id={`${groupId}-${s.country}`}
          hidden={s.country !== country}
          aria-label={`Fees in ${s.countryName}`}
          data-testid={`fee-schedule-${s.country}`}
          className="mt-8"
        >
          <ScheduleTable schedule={s} />
          {s.configured && <Calculator schedule={s} />}
        </section>
      ))}
    </div>
  );
}

function ScheduleTable({ schedule: s }: { schedule: PublicFeeSchedule }) {
  if (!s.configured) {
    return (
      <div className={`${MK_PANEL} p-6 text-brand-ui text-brand-ink-2`}>
        The platform fee for {s.countryName} has not been published yet. Any fee on an order is
        shown in full at checkout before you pay.
      </div>
    );
  }
  return (
    <div className={MK_PANEL}>
      <div className="border-b border-brand-line px-5 py-4">
        <h3 className="font-brand-display text-brand-d3 text-brand-ink">
          Platform fee in {s.countryName} ({s.currency})
        </h3>
        <p className="mt-1 text-brand-meta text-brand-ink-3">
          Each paid ticket is charged by the band for its own price, after any discount. Free
          tickets and free events have no platform fee.
        </p>
      </div>
      <div
        className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-focus"
        tabIndex={0}
        role="region"
        aria-label={`Platform fee bands in ${s.countryName}`}
      >
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-brand-line">
              <th
                scope="col"
                className="px-4 py-3 sm:px-5 text-brand-meta font-semibold text-brand-ink-3"
              >
                Ticket price
              </th>
              <th
                scope="col"
                className="px-4 py-3 sm:px-5 text-brand-meta font-semibold text-brand-ink-3"
              >
                Platform fee
              </th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-brand-line">
              <td className="px-4 py-3 sm:px-5 text-brand-ui text-brand-ink">Free events</td>
              <td className="px-4 py-3 sm:px-5 text-brand-ui font-semibold text-brand-ink">
                No platform fee
              </td>
            </tr>
            {s.bands.map((b) => (
              <tr
                key={`${b.minMinor}-${b.maxMinor}`}
                className="border-b border-brand-line last:border-0"
              >
                <td className="px-4 py-3 sm:px-5 text-brand-ui text-brand-ink">
                  {bandRangeText(b, s.currency)}
                </td>
                <td className="px-4 py-3 sm:px-5 text-brand-ui font-semibold text-brand-ink">
                  {bandFeeText(b, s.currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="space-y-1 border-t border-brand-line px-5 py-4 text-brand-meta text-brand-ink-2">
        <p>
          {s.paymentProcessingFixedMinor
            ? `Payment processing: ${processingRateText(s.paymentProcessingBps, s.paymentProcessingFixedMinor, s.currency)} per order (the percentage is of the tickets plus the platform fee), shown as its own line at checkout.`
            : `Payment processing: ${processingRateText(s.paymentProcessingBps, 0, s.currency)} of the tickets plus the platform fee, shown as its own line at checkout.`}
        </p>
        {s.hasRegionalBands && (
          <p>Some states or regions have their own bands. Checkout uses the venue&apos;s.</p>
        )}
        <p>
          Operated in {s.countryName} by {s.operator}.
        </p>
      </div>
    </div>
  );
}

function Calculator({ schedule: s }: { schedule: PublicFeeSchedule }) {
  const start = s.bands[Math.min(2, s.bands.length - 1)]?.minMinor ?? 0;
  const [lines, setLines] = useState<Line[]>([{ price: (start / 100).toFixed(2), qty: 2 }]);
  const [discount, setDiscount] = useState('');
  const [result, setResult] = useState<PublicFeeEstimate | null>(null);
  const [error, setError] = useState<string | null>(null);
  const formId = useId();

  const request = useMemo(() => {
    const parsed = lines.map((l) => ({ unitPriceMinor: toMinor(l.price), quantity: l.qty }));
    const discountMinor = discount.trim() ? toMinor(discount) : 0;
    if (parsed.some((l) => l.unitPriceMinor == null) || discountMinor == null) return null;
    return {
      country: s.country,
      lines: parsed as { unitPriceMinor: number; quantity: number }[],
      discountMinor,
    };
  }, [lines, discount, s.country]);

  useEffect(() => {
    if (!request) {
      setError('Enter prices like 250 or 12.50.');
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      api.publicFees
        .estimate(request)
        .then((r) => {
          if (!live) return;
          setResult(r);
          setError(null);
        })
        .catch(() => live && setError('The estimate is not available right now.'));
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [request]);

  const m = (v: number) => money(v, s.currency);
  const update = (i: number, patch: Partial<Line>) =>
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  return (
    <div className={`${MK_PANEL} mt-6 p-5`} data-testid={`fee-calculator-${s.country}`}>
      <h3 className="font-brand-display text-brand-d3 text-brand-ink">Fee calculator</h3>
      <p className="mt-1 text-brand-meta text-brand-ink-3">
        For an event where the attendee pays the fees. Use 0 for a free ticket.
      </p>
      <div className="mt-5 grid gap-6 grid-cols-1 lg:grid-cols-2">
        <div className="space-y-3">
          {lines.map((l, i) => (
            <div key={i} className="flex items-end gap-3">
              <label className="flex-1 text-brand-meta text-brand-ink-2">
                Ticket price ({s.currency})
                <input
                  inputMode="decimal"
                  className={`${MK_FIELD} mt-1`}
                  value={l.price}
                  onChange={(e) => update(i, { price: e.target.value })}
                  aria-describedby={`${formId}-err`}
                  data-testid={`fee-price-${i}`}
                />
              </label>
              <label className="w-24 text-brand-meta text-brand-ink-2">
                Quantity
                <select
                  className={`${MK_FIELD} mt-1`}
                  value={l.qty}
                  onChange={(e) => update(i, { qty: Number(e.target.value) })}
                  data-testid={`fee-qty-${i}`}
                >
                  {Array.from({ length: 20 }, (_, k) => k + 1).map((q) => (
                    <option key={q} value={q}>
                      {q}
                    </option>
                  ))}
                </select>
              </label>
              {lines.length > 1 && (
                <button
                  type="button"
                  className={`mb-2 text-brand-meta text-brand-ink-3 underline ${MK_FOCUS}`}
                  onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}
                >
                  Remove
                </button>
              )}
            </div>
          ))}
          {lines.length < 3 && (
            <button
              type="button"
              className={`text-brand-meta font-semibold text-brand-ink underline ${MK_FOCUS}`}
              onClick={() => setLines((ls) => [...ls, { price: '0.00', qty: 1 }])}
              data-testid="fee-add-line"
            >
              Add another ticket type
            </button>
          )}
          <label className="block text-brand-meta text-brand-ink-2">
            Discount on the order ({s.currency}, optional)
            <input
              inputMode="decimal"
              className={`${MK_FIELD} mt-1`}
              value={discount}
              onChange={(e) => setDiscount(e.target.value)}
              placeholder="0"
              data-testid="fee-discount"
            />
          </label>
        </div>

        <div aria-live="polite">
          <p id={`${formId}-err`} className="text-brand-meta text-brand-caution">
            {error}
          </p>
          {result && !error && (
            <dl className="space-y-2 text-brand-ui" data-testid="fee-result">
              <Row label="Tickets" value={m(result.subtotalMinor)} />
              {result.discountMinor > 0 && (
                <Row label="Discount" value={`- ${m(result.discountMinor)}`} />
              )}
              <Row
                label={
                  result.band
                    ? `Platform fee (${bandFeeText(result.band, s.currency)})`
                    : 'Platform fee'
                }
                value={m(result.platformFeeMinor)}
                testId="fee-platform"
              />
              <Row
                label={`Payment processing (${processingRateText(s.paymentProcessingBps, s.paymentProcessingFixedMinor, s.currency)})`}
                value={m(result.paymentProcessingMinor)}
                testId="fee-processing"
              />
              <Row
                label="Total before tax"
                value={m(result.totalBeforeTaxMinor)}
                strong
                testId="fee-total"
              />
            </dl>
          )}
          {result && !error && (
            <p className="pt-3 text-brand-meta text-brand-ink-3">
              An estimate from the published schedule. Taxes, a regional band, or a fee the
              organizer absorbs or has reduced can change the amount; checkout shows the exact total
              before you pay.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function Row({
  label,
  value,
  strong,
  testId,
}: {
  label: string;
  value: string;
  strong?: boolean;
  testId?: string;
}) {
  return (
    // One <div> per pair, directly inside the <dl>: the only grouping a description list allows.
    <div
      className={`flex items-baseline justify-between gap-4 ${strong ? 'border-t border-brand-line pt-2' : ''}`}
    >
      <dt className={strong ? 'font-semibold text-brand-ink' : 'text-brand-ink-2'}>{label}</dt>
      <dd
        className={`tabular-nums ${strong ? 'font-semibold text-brand-ink' : 'text-brand-ink'}`}
        data-testid={testId}
      >
        {value}
      </dd>
    </div>
  );
}
