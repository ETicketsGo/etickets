import type { ProcessingFeeLookup } from './payment-provider.interface';

/**
 * Reading a provider's ACTUAL processing fee off its own payment record.
 *
 * Pure, so the rules are tested without a network: which states have a settled fee, which field
 * holds it, and what counts as "not yet". Used when an organizer cancels a paid show and bears
 * the fee the provider keeps on the refund (owner policy 2026-12-12). The figure must be the
 * provider's, never `Booking.paymentFeeMinor` (our own estimate charged to the buyer), so every
 * doubt here is NOT_YET rather than a number.
 */

/** The fields of a Razorpay payment entity this reads. Amounts are integer paise. */
export interface RazorpayPaymentFee {
  id?: string;
  status?: string | null;
  currency?: string | null;
  /** Razorpay's fee on the payment, its GST INCLUDED (`tax` is the GST part of it). */
  fee?: number | string | null;
  tax?: number | string | null;
  /** card, upi, netbanking, wallet, emi, cardless_emi, paylater. */
  method?: string | null;
  international?: boolean | null;
}

const methodOf = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim().toLowerCase() : null;

const asInt = (v: number | string | null | undefined): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

/**
 * Razorpay sets `fee` (and `tax`) on a payment once it is captured, and keeps it when the payment
 * is later refunded. Before capture there is no fee, and a fee on a failed payment is not ours.
 */
export function razorpayProcessingFee(p: RazorpayPaymentFee): ProcessingFeeLookup {
  const status = String(p.status ?? '');
  if (status !== 'captured' && status !== 'refunded') {
    return {
      kind: 'NOT_YET',
      reason: `Razorpay payment ${p.id ?? ''} is ${status || 'unknown'}, so it has no settled fee.`,
    };
  }
  const fee = asInt(p.fee);
  if (fee === null) {
    return {
      kind: 'NOT_YET',
      reason: `Razorpay has not stated the fee on payment ${p.id ?? ''} yet.`,
    };
  }
  const tax = asInt(p.tax) ?? 0;
  return {
    kind: 'KNOWN',
    feeMinor: fee,
    // GST is part of the fee; a tax larger than the fee is a provider fault we do not repeat.
    taxMinor: Math.min(tax, fee),
    currency: String(p.currency ?? '').toUpperCase(),
    source: 'razorpay_payment_fee',
    method: methodOf(p.method),
    international: typeof p.international === 'boolean' ? p.international : null,
  };
}

/**
 * The one captured payment on a Razorpay order, or why there is not exactly one. A second captured
 * payment on an order is a double payment that recovery refunds on its own; whose fee to charge
 * is then a person's call, not ours.
 */
export function onlyCapturedRazorpayPayment(
  orderId: string,
  payments: RazorpayPaymentFee[],
): RazorpayPaymentFee | { reason: string } {
  const paid = payments.filter((p) => ['captured', 'refunded'].includes(String(p.status)));
  if (paid.length === 1) return paid[0];
  return {
    reason:
      paid.length === 0
        ? `Razorpay holds no captured payment on order ${orderId}.`
        : `Razorpay holds ${paid.length} captured payments on order ${orderId}; a person must say which fee applies.`,
  };
}

/** The fields of a Stripe balance transaction this reads. Amounts are integer minor units. */
export interface StripeBalanceTransactionFee {
  id?: string;
  currency?: string | null;
  /** Stripe's whole fee on the charge (its tax included), which Stripe keeps on a refund. */
  fee?: number | null;
  fee_details?: Array<{ amount?: number | null; type?: string | null }> | null;
}

/**
 * Stripe writes the fee on the charge's balance transaction, which exists once the charge has
 * succeeded; a charge whose balance transaction is not created yet has no fee to read.
 */
/** The fields of a Stripe charge this reads: how the buyer paid, and the card's country. */
export interface StripeChargeMethod {
  payment_method_details?: {
    type?: string | null;
    card?: { country?: string | null } | null;
  } | null;
}

/** The country a Stripe account in each currency is in, to tell a foreign card. */
const HOME_COUNTRY: Record<string, string> = { USD: 'US', CAD: 'CA', GBP: 'GB', AUD: 'AU' };

export function stripeProcessingFee(
  bt: StripeBalanceTransactionFee | string | null | undefined,
  charge?: StripeChargeMethod | null,
): ProcessingFeeLookup {
  if (!bt || typeof bt === 'string') {
    return {
      kind: 'NOT_YET',
      reason: 'Stripe has not created the balance transaction for this charge yet.',
    };
  }
  const fee = typeof bt.fee === 'number' && Number.isInteger(bt.fee) && bt.fee >= 0 ? bt.fee : null;
  if (fee === null) {
    return { kind: 'NOT_YET', reason: `Stripe balance transaction ${bt.id ?? ''} states no fee.` };
  }
  const tax = (bt.fee_details ?? [])
    .filter((d) => d.type === 'tax')
    .reduce((sum, d) => sum + (typeof d.amount === 'number' ? d.amount : 0), 0);
  return {
    kind: 'KNOWN',
    feeMinor: fee,
    taxMinor: Math.min(Math.max(0, tax), fee),
    currency: String(bt.currency ?? '').toUpperCase(),
    source: 'stripe_balance_transaction',
    ...stripeMethod(charge, String(bt.currency ?? '').toUpperCase()),
  };
}

function stripeMethod(
  charge: StripeChargeMethod | null | undefined,
  currency: string,
): { method: string | null; international: boolean | null } {
  const details = charge?.payment_method_details ?? null;
  const method = methodOf(details?.type);
  const country = details?.card?.country ? String(details.card.country).toUpperCase() : null;
  const home = HOME_COUNTRY[currency] ?? null;
  return {
    method,
    international: method === 'card' && country && home ? country !== home : null,
  };
}
