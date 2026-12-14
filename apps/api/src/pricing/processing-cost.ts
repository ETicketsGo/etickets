/**
 * COST RECOVERY: the processing fee a buyer pays is the payment provider's own cost on the
 * payment, and no more (owner, 2026-12-14: "the processing fee only RECOVERS the provider's
 * actual cost. It is not a revenue source").
 *
 * The provider takes its fee on the amount it CHARGES, and when the buyer pays the processing
 * fee that amount includes the fee itself (and any tax on it). So the fee F is the smallest
 * whole minor amount with
 *
 *     F >= providerCost(T(F))
 *
 * where T(F) is everything the buyer is charged when the processing fee is F: tickets after
 * coupons, the booking fee, tax added on top, and F with any tax on it. No buffer is added: F
 * is exact under the provider's own rounding, modelled below and calibrated against the fees
 * the providers actually recorded on QA payments.
 *
 * How F is found: T is non-decreasing in F (a larger fee never lowers the charge) and so is the
 * provider's cost in T, so g(F) = providerCost(T(F)) is non-decreasing. Iterating F <- g(F)
 * from 0 climbs to the LEAST F with F >= g(F): every step stays at or below any solution
 * (F <= F* implies g(F) <= g(F*) <= F*), the sequence never falls, and it stops at the first
 * F with g(F) = F. Each step moves by a few percent of the last, so it takes a handful of steps.
 * The property tests sweep amounts 1..1,000,000 proving F >= cost and F - 1 < cost.
 */

/**
 * How a provider rounds its fee. Calibrated against the fees the providers recorded on real QA
 * payments (2026-12-14):
 *
 *   - `razorpay`: the fee is ROUNDED UP to a whole paisa, ceil(amount x percent) + fixed, and
 *     the GST on it is two halves (CGST + SGST), each rounded half up: 2 x round(fee x 9%).
 *     Matched 158 of 159 domestic non-card QA payments (netbanking, wallet, EMI) exactly, fee
 *     and tax both. Razorpay TEST-mode card payments state no GST and vary their percentage,
 *     so they calibrate nothing.
 *   - `stripe`: round half up(amount x percent) + fixed, tax (none in the US) the same way.
 *     Matched 3 of 3 recorded QA payments (Stripe: "rounded to the nearest cent").
 */
export type ProviderCostModel = 'razorpay' | 'stripe';

/** The provider's rates for one market, as an administrator stores them. */
export interface ProviderCostRate {
  model: ProviderCostModel;
  /** Percentage of the charged amount, in basis points (2.9% = 290). */
  percentBps: number;
  /** Fixed part per payment, in minor units (30 = 30 cents). */
  fixedMinor: number;
  /** Tax on the provider's fee, in basis points of that fee (18% GST = 1800). */
  taxOnFeeBps: number;
}

/** round half up (n / d) for non-negative integers, in exact integer arithmetic. */
function roundHalfUp(n: number, d: number): number {
  return Math.floor((2 * n + d) / (2 * d));
}

/** ceil (n / d) for non-negative integers. */
function ceilDiv(n: number, d: number): number {
  return Math.floor((n + d - 1) / d);
}

/** The provider's fee (its tax included) on a payment of `amountMinor`, and the tax part. */
export function providerCostParts(
  amountMinor: number,
  rate: ProviderCostRate,
): { feeMinor: number; taxMinor: number; totalMinor: number } {
  if (!(amountMinor > 0)) return { feeMinor: 0, taxMinor: 0, totalMinor: 0 };
  const a = Math.round(amountMinor);
  if (rate.model === 'razorpay') {
    const fee = ceilDiv(a * rate.percentBps, 10_000) + rate.fixedMinor;
    // CGST and SGST, each half the rate, each rounded half up to a paisa.
    const tax = 2 * roundHalfUp(fee * rate.taxOnFeeBps, 20_000);
    return { feeMinor: fee, taxMinor: tax, totalMinor: fee + tax };
  }
  const fee = roundHalfUp(a * rate.percentBps, 10_000) + rate.fixedMinor;
  const tax = roundHalfUp(fee * rate.taxOnFeeBps, 10_000);
  return { feeMinor: fee, taxMinor: tax, totalMinor: fee + tax };
}

/** What the provider keeps on a payment of `amountMinor`, its tax included. */
export function providerCostMinor(amountMinor: number, rate: ProviderCostRate): number {
  return providerCostParts(amountMinor, rate).totalMinor;
}

/** More steps than any real amount needs; reaching it is a fault, never a price. */
export const COST_RECOVERY_MAX_STEPS = 64;

function notConverged(): never {
  throw new Error('cost-recovery processing fee did not converge');
}

/**
 * The least F with F >= providerCost(chargedFor(F)). `chargedFor` is what the buyer is charged
 * when the processing fee is F; it must not decrease as F grows.
 */
export function costRecoveryFeeMinor(
  chargedFor: (feeMinor: number) => number,
  rate: ProviderCostRate,
): number {
  let f = 0;
  for (let i = 0; i < COST_RECOVERY_MAX_STEPS; i++) {
    const next = providerCostMinor(chargedFor(f), rate);
    if (next <= f) return f;
    f = next;
  }
  return notConverged();
}

/** The same, for a charge that needs an asynchronous step (a tax provider). */
export async function costRecoveryFeeMinorAsync(
  chargedFor: (feeMinor: number) => Promise<number>,
  rate: ProviderCostRate,
): Promise<number> {
  let f = 0;
  for (let i = 0; i < COST_RECOVERY_MAX_STEPS; i++) {
    const next = providerCostMinor(await chargedFor(f), rate);
    if (next <= f) return f;
    f = next;
  }
  return notConverged();
}
