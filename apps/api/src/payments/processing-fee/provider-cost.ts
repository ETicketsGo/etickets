import type { ProcessingFeeLookup } from '../provider/payment-provider.interface';
import { estimateProcessingFee, type RatedProvider } from './processing-fee-rates';

/**
 * What a payment provider keeps on one paid online booking, for the cancellation PREVIEW, and
 * where that figure came from. In order of preference:
 *   RECORDED   - the provider's actual fee, written on the payment after it succeeded;
 *   LOOKED_UP  - read from the provider just now (read only; nothing is written);
 *   ESTIMATED  - the provider's published standard rate (`processing-fee-rates.ts`);
 *   NO_FEE     - a provider that charges nothing (the test gateway).
 *
 * Never `Booking.paymentFeeMinor`: that is the fee the BUYER was charged, our own figure, and it
 * is not what the provider keeps (QA 2026-12-13: a $10 Stripe ticket previewed 22c and was then
 * charged 63c).
 */
export type ProviderCostKind = 'RECORDED' | 'LOOKED_UP' | 'ESTIMATED' | 'NO_FEE';

export interface ProviderCost {
  amountMinor: number;
  kind: ProviderCostKind;
  /** The published rate behind an ESTIMATED figure. */
  rate?: RatedProvider | null;
}

export interface ProviderCostPayment {
  provider: string;
  providerRef: string | null;
  processingFeeMinor: number | null;
  currency: string;
  amountMinor: number;
}

export interface ProviderCostBooking {
  paymentMethod: string;
  totalMinor: number;
  currency: string;
  payment: ProviderCostPayment | null;
}

export type FeeLookup = (providerRef: string, provider: string) => Promise<ProcessingFeeLookup>;

/** At most this many provider lookups per preview; the rest are estimated. */
export const PREVIEW_MAX_LOOKUPS = 10;
/** Each lookup is given up after this long, and the booking estimated. */
export const PREVIEW_LOOKUP_TIMEOUT_MS = 2_500;

const LOOKUP_PROVIDERS = new Set(['stripe', 'razorpay']);

const sameCurrency = (a: string | null | undefined, b: string) =>
  !!a && a.toUpperCase() === b.toUpperCase();

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** The published-rate estimate for one paid booking (NO_FEE for a provider that charges nothing). */
export function estimatedProviderCost(b: {
  provider: string | null;
  currency: string;
  totalMinor: number;
  amountMinor?: number;
}): ProviderCost {
  const e = estimateProcessingFee({
    provider: b.provider,
    currency: b.currency,
    amountMinor: b.amountMinor ?? b.totalMinor,
  });
  return e.rate === null
    ? { amountMinor: 0, kind: 'NO_FEE' }
    : { amountMinor: e.feeMinor, kind: 'ESTIMATED', rate: e.rate };
}

const estimated = (b: ProviderCostBooking): ProviderCost =>
  estimatedProviderCost({
    provider: b.payment?.provider ?? null,
    currency: b.currency,
    totalMinor: b.totalMinor,
    amountMinor: b.payment?.amountMinor,
  });

/**
 * The provider cost of each booking (null for a booking nothing is charged on: cash or free).
 * `lookup` absent means no provider is asked. Lookups run together, each bounded in time, and a
 * failed, late, not-yet-known or other-currency answer falls back to the estimate.
 */
export async function resolveProviderCosts(
  bookings: ProviderCostBooking[],
  lookup?: FeeLookup,
  opts: { maxLookups?: number; timeoutMs?: number } = {},
): Promise<(ProviderCost | null)[]> {
  const maxLookups = opts.maxLookups ?? PREVIEW_MAX_LOOKUPS;
  const timeoutMs = opts.timeoutMs ?? PREVIEW_LOOKUP_TIMEOUT_MS;
  let lookups = 0;
  return Promise.all(
    bookings.map(async (b): Promise<ProviderCost | null> => {
      if (b.paymentMethod === 'CASH' || !(b.totalMinor > 0)) return null;
      const p = b.payment;
      if (!p) return estimated(b);
      if (p.provider === 'mock') return { amountMinor: 0, kind: 'NO_FEE' };
      if (
        p.processingFeeMinor !== null &&
        p.processingFeeMinor >= 0 &&
        sameCurrency(p.currency, b.currency)
      ) {
        return { amountMinor: p.processingFeeMinor, kind: 'RECORDED' };
      }
      if (!lookup || !p.providerRef || !LOOKUP_PROVIDERS.has(p.provider)) return estimated(b);
      if (lookups >= maxLookups) return estimated(b);
      lookups += 1;
      try {
        const fee = await withTimeout(lookup(p.providerRef, p.provider), timeoutMs);
        if (fee.kind === 'KNOWN' && sameCurrency(fee.currency, b.currency)) {
          return { amountMinor: fee.feeMinor, kind: 'LOOKED_UP' };
        }
      } catch {
        /* the estimate below stands in; the preview never fails on a provider */
      }
      return estimated(b);
    }),
  );
}
