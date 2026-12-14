import { money } from '@eticketsgo/web-kit';
import { formatMajor, parseMajor } from './fee-schedule-draft';

/**
 * The words and numbers of the processing fee card, kept pure so they are tested without a
 * browser. Plain ASCII.
 */

/** 250 -> "2.5", 300 -> "3", 0 -> "0". */
export function bpsText(bps: number): string {
  return String(Number((bps / 100).toFixed(2)));
}

/** "2.5" -> 250. Null unless 0 to 10 with at most two decimals. */
export function parsePercent(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const bps = Math.round(Number(text) * 100);
  return bps >= 0 && bps <= 1_000 ? bps : null;
}

/** "0.30" -> 30; empty is 0. Null unless 0 to 10.00 in the currency. */
export function parseFixed(raw: string, currency: string): number | null {
  if (raw.trim() === '') return 0;
  const minor = parseMajor(raw, currency);
  return minor !== null && minor <= 1_000 ? minor : null;
}

/** The fixed part as the field shows it: 30 -> "0.30", 0 -> "". */
export function fixedField(minor: number, currency: string): string {
  return minor ? formatMajor(minor, currency) : '';
}

/** "2.5% per booking" or "3% + $0.30 per booking". */
export function rateText(percentBps: number, fixedMinor: number, currency: string): string {
  const pct = `${bpsText(percentBps)}%`;
  return `${fixedMinor ? `${pct} + ${money(fixedMinor, currency)}` : pct} per booking`;
}

/** The provider's published domestic rate, e.g. "Stripe 2.9% + 30c per charge". */
export function providerText(
  p: {
    name: string;
    percentBps: number;
    fixedMinor: number;
    taxOnFeeBps: number;
  },
  currency: string,
): string {
  const parts = [`${bpsText(p.percentBps)}%`];
  if (p.fixedMinor) parts.push(money(p.fixedMinor, currency));
  const tax = p.taxOnFeeBps ? ` plus ${bpsText(p.taxOnFeeBps)}% GST on its fee` : '';
  return `${p.name} charges ${parts.join(' + ')} per payment${tax}, on the total the buyer pays.`;
}

/**
 * A worked example for one booking at this rate: the processing fee on a sample order (tickets +
 * booking fee), rounded half up once per booking, as checkout charges it.
 */
export function exampleFee(baseMinor: number, percentBps: number, fixedMinor: number): number {
  if (baseMinor <= 0) return 0;
  return Math.round((percentBps * baseMinor) / 10_000) + fixedMinor;
}

/** "18" -> 1800 (tax on the provider's fee). Null unless 0 to 30 with at most two decimals. */
export function parseTaxPercent(raw: string): number | null {
  const text = raw.trim();
  if (text === '') return 0;
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const bps = Math.round(Number(text) * 100);
  return bps >= 0 && bps <= 3_000 ? bps : null;
}

export interface ProviderRatesView {
  percentBps: number;
  fixedMinor: number;
  taxOnFeeBps: number;
}

/** "2% + 18% GST on the fee" or "2.9% + $0.30". */
export function providerRatesText(p: ProviderRatesView, currency: string): string {
  const parts = [`${bpsText(p.percentBps)}%`];
  if (p.fixedMinor) parts.push(money(p.fixedMinor, currency));
  const tax = p.taxOnFeeBps ? ` + ${bpsText(p.taxOnFeeBps)}% GST on the fee` : '';
  return `${parts.join(' + ')}${tax}`;
}

/**
 * The provider's cost on a payment, rounded as the provider rounds it (the api's
 * pricing/processing-cost.ts, calibrated against recorded QA payments): Razorpay (INR) rounds
 * its fee up and charges GST as two halves each rounded half up; Stripe rounds half up.
 */
export function providerCost(amountMinor: number, p: ProviderRatesView, currency: string): number {
  if (!(amountMinor > 0)) return 0;
  const half = (n: number, d: number) => Math.floor((2 * n + d) / (2 * d));
  if (currency.toUpperCase() === 'INR') {
    const fee = Math.floor((amountMinor * p.percentBps + 9_999) / 10_000) + p.fixedMinor;
    return fee + 2 * half(fee * p.taxOnFeeBps, 20_000);
  }
  const fee = half(amountMinor * p.percentBps, 10_000) + p.fixedMinor;
  return fee + half(fee * p.taxOnFeeBps, 10_000);
}

/**
 * The cost-recovery fee a buyer pays on an order of `baseMinor` (tickets + booking fee, no tax):
 * the least F that covers the provider's cost on everything charged, F included.
 */
export function costRecoveryExample(
  baseMinor: number,
  p: ProviderRatesView,
  currency: string,
): number {
  if (baseMinor <= 0) return 0;
  let f = 0;
  for (let i = 0; i < 64; i++) {
    const next = providerCost(baseMinor + f, p, currency);
    if (next <= f) return f;
    f = next;
  }
  return f;
}

/** The four-way processing split, as lines for a money section. */
export interface ProcessingSplitView {
  payments: number;
  processingFeesMinor: number;
  /** Optional so an api from before this field still renders (shown as nothing given back). */
  processingFeesReturnedMinor?: number;
  knownCostPayments: number;
  unknownCostPayments: number;
  providerCostMinor: number;
  processingFeesOnKnownMinor: number;
  differenceMinor: number;
  providerTaxMinor?: number;
  providerTaxKnownPayments?: number;
  internationalPayments?: number;
  internationalExtraMinor?: number;
  byMethod?: {
    method: string;
    payments: number;
    processingFeesMinor: number;
    knownCostPayments: number;
    providerCostMinor: number;
  }[];
}

export function processingSplitLines(
  s: ProcessingSplitView,
  m: (minor: number) => string,
): { label: string; value: string; note?: string; strong?: boolean; muted?: boolean }[] {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  return [
    {
      label: 'Processing fees collected',
      value: m(s.processingFeesMinor),
      note: `On ${plural(s.payments, 'captured payment')}, whoever bore the fee.`,
    },
    {
      label: 'Given back on cancellations',
      value:
        (s.processingFeesReturnedMinor ?? 0) ? `- ${m(s.processingFeesReturnedMinor ?? 0)}` : m(0),
      note: 'Refunded to buyers when a show or event was cancelled. The provider still kept its cost.',
      muted: true,
    },
    {
      label: 'Provider cost (recorded)',
      value: s.knownCostPayments ? m(s.providerCostMinor) : 'Unknown',
      note: !s.knownCostPayments
        ? `No payment has the provider's own figure yet (${plural(s.unknownCostPayments, 'payment')}). Not estimated.`
        : s.unknownCostPayments
          ? `On ${plural(s.knownCostPayments, 'payment')} with the provider's own figure. ${plural(s.unknownCostPayments, 'payment')} without one: unknown, not estimated.`
          : `On ${s.knownCostPayments === 1 ? 'the' : 'all'} ${plural(s.knownCostPayments, 'payment')}, the provider's own figure.`,
    },
    {
      label: 'Processing fees kept on those payments',
      value: s.knownCostPayments ? m(s.processingFeesOnKnownMinor) : 'Unknown',
      muted: true,
    },
    {
      label: 'Difference (kept minus provider cost)',
      value: !s.knownCostPayments
        ? 'Unknown'
        : s.differenceMinor < 0
          ? `- ${m(-s.differenceMinor)}`
          : m(s.differenceMinor),
      note: s.knownCostPayments
        ? `Over the ${plural(s.knownCostPayments, 'payment')} with a recorded cost only.`
        : 'Shown once a provider cost is recorded.',
      strong: true,
    },
    ...(s.providerTaxMinor !== undefined
      ? [
          {
            label: 'Provider tax inside its cost (GST)',
            value: s.providerTaxKnownPayments ? m(s.providerTaxMinor) : 'Unknown',
            note: s.providerTaxKnownPayments
              ? `Part of the provider cost above, on ${plural(s.providerTaxKnownPayments, 'payment')} where the provider stated it.`
              : 'Not stated by the provider on any payment yet.',
            muted: true,
          },
        ]
      : []),
    ...(s.internationalPayments !== undefined
      ? [
          {
            label: 'International extra cost (absorbed)',
            // Never 0.00 when nothing is recorded: payments from before the international flag
            // was recorded do not say whether the card was international.
            value: s.internationalPayments ? m(s.internationalExtraMinor ?? 0) : 'Unknown',
            note: s.internationalPayments
              ? `On ${plural(s.internationalPayments, 'international payment')}: what the provider kept minus the domestic rate on the same amount. Buyers are charged the domestic cost.`
              : 'No international payment with a recorded cost yet. Older payments do not say whether the card was international.',
            muted: true,
          },
        ]
      : []),
    ...(s.byMethod ?? []).map((b) => ({
      label: `By method: ${b.method === 'unknown' ? 'not stated' : b.method}`,
      value: `${m(b.processingFeesMinor)} collected, cost ${b.knownCostPayments ? m(b.providerCostMinor) : 'Unknown'}`,
      note: `${plural(b.payments, 'payment')}${b.knownCostPayments && b.knownCostPayments < b.payments ? `, cost recorded on ${b.knownCostPayments}` : ''}.`,
      muted: true,
    })),
  ];
}
