/**
 * The payment providers' PUBLISHED standard processing rates, in one place.
 *
 * Used only to ESTIMATE what a provider will keep on a payment when its actual fee is neither
 * recorded on the payment nor readable from the provider right now (the organizer's cancellation
 * preview). Never what anybody is charged: a cancellation is charged the provider's own figure
 * (`CancellationCostService`). Never the fee charged to buyers or organizers either: those are
 * the platform's fee settings, which live elsewhere and are not read here.
 *
 * Sources (standard, published, no negotiated pricing):
 *   - Razorpay India, standard plan: 2% of the payment, plus 18% GST on that fee.
 *     https://razorpay.com/pricing/
 *   - Stripe US, standard online card: 2.9% + 30 cents per successful charge.
 *     https://stripe.com/pricing
 *
 * To change a rate, change it here; every estimate and its on-screen basis follow.
 */

export interface ProviderRate {
  /** Percentage of the payment, in basis points (2.9% = 290). */
  percentBps: number;
  /** Fixed part per payment, in the payment's minor units. */
  fixedMinor: number;
  /** Tax on the provider's fee, in basis points of the fee (18% GST = 1800). */
  taxOnFeeBps: number;
  /** One short line for the screen, plain ASCII. */
  label: string;
}

export const PROVIDER_RATES = {
  razorpay: { percentBps: 200, fixedMinor: 0, taxOnFeeBps: 1800, label: 'Razorpay 2% + 18% GST' },
  stripe: { percentBps: 290, fixedMinor: 30, taxOnFeeBps: 0, label: 'Stripe 2.9% + 30c' },
} as const satisfies Record<string, ProviderRate>;

export type RatedProvider = keyof typeof PROVIDER_RATES;

/** Providers that take no money for processing: the test gateway. */
const NO_FEE_PROVIDERS = new Set(['mock']);

/**
 * Which published rate applies to a payment. The provider that took it when known; otherwise the
 * one that serves its currency (INR is Razorpay, everything else Stripe), which is how checkout
 * routes a payment. Null for a provider that charges nothing.
 */
export function rateFor(
  provider: string | null | undefined,
  currency: string,
): RatedProvider | null {
  const p = (provider ?? '').toLowerCase();
  if (NO_FEE_PROVIDERS.has(p)) return null;
  if (p === 'razorpay' || p === 'stripe') return p;
  return currency.toUpperCase() === 'INR' ? 'razorpay' : 'stripe';
}

/**
 * The estimated fee on one payment, in its minor units: percentage + fixed part, then tax on that
 * fee, each step rounded half up to a whole minor unit. Zero for a free payment or a provider that
 * charges nothing.
 */
export function estimateProcessingFee(input: {
  provider: string | null | undefined;
  currency: string;
  amountMinor: number;
}): { feeMinor: number; rate: RatedProvider | null } {
  const rate = rateFor(input.provider, input.currency);
  if (rate === null || !(input.amountMinor > 0)) return { feeMinor: 0, rate };
  const r: ProviderRate = PROVIDER_RATES[rate];
  const fee = Math.round((input.amountMinor * r.percentBps) / 10_000) + r.fixedMinor;
  const tax = Math.round((fee * r.taxOnFeeBps) / 10_000);
  return { feeMinor: fee + tax, rate };
}
