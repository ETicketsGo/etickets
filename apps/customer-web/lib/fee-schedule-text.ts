import { money, type PublicFeeBand } from '@eticketsgo/web-kit';

/**
 * Plain words for a published fee band, from its numbers.
 *
 * The admin console's band LABEL is not shown: it is free text a person typed, and the page must
 * say what the engine actually does with the numbers. Every word here is derived from the stored
 * band, so a schedule change needs no copy change.
 */

/** A rate in basis points as a percentage without trailing zeros: 300 -> "3", 250 -> "2.5". */
export function percentText(bps: number | null | undefined): string {
  return String(Number(((bps ?? 0) / 100).toFixed(2)));
}

/** The range a band covers, on the order's ticket total after discount. */
export function bandRangeText(band: PublicFeeBand, currency: string): string {
  const from = money(band.minMinor, currency);
  return band.maxMinor == null
    ? `${from} and above`
    : `${from} - ${money(band.maxMinor, currency)}`;
}

/** What a band charges. */
export function bandFeeText(band: PublicFeeBand, currency: string): string {
  const m = (v: number) => money(v, currency);
  const base =
    band.type === 'FIXED_PER_TICKET'
      ? `${m(band.feeMinor)} per ticket`
      : band.type === 'COMBINED'
        ? `${percentText(band.percentBps)}% of the order + ${m(band.feeMinor)} per ticket`
        : band.type === 'PERCENT'
          ? `${percentText(band.percentBps)}% of the order`
          : `${m(band.feeMinor)} per order`;
  const limits = [
    band.minFeeMinor != null ? `at least ${m(band.minFeeMinor)}` : null,
    band.maxFeeMinor != null ? `at most ${m(band.maxFeeMinor)}` : null,
  ].filter(Boolean);
  return limits.length ? `${base} (${limits.join(', ')} per order)` : base;
}

/**
 * The payment processing rate in words: "2.5%", or "3% + $0.30" when it has a fixed part (charged
 * once per order, never per ticket).
 */
export function processingRateText(
  percentBps: number,
  fixedMinor: number | null | undefined,
  currency: string,
): string {
  const pct = `${percentText(percentBps)}%`;
  return fixedMinor ? `${pct} + ${money(fixedMinor, currency)}` : pct;
}

/** "12.34" -> 1234 minor units, or null when it is not a non-negative amount. */
export function toMinor(text: string): number | null {
  const t = text.trim();
  if (!/^\d{1,9}(\.\d{0,2})?$/.test(t)) return null;
  return Math.round(Number(t) * 100);
}
