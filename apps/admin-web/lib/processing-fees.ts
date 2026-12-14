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
  ];
}
