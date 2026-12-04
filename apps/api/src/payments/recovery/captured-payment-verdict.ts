import type { PaymentStatusResult } from '../provider/payment-provider.interface';

/**
 * What the provider says about an order whose booking is about to be thrown away.
 *
 * Four answers, not two. "No payment" and "I could not ask" look the same from the
 * database and mean opposite things: one is an abandoned cart, the other is possibly a
 * captured payment we have not heard about yet. Collapsing them is the defect this type
 * exists to prevent - see `docs/incidents/2026-10-06-payment-capture-without-confirmation.md`.
 *
 * `in_progress` (added 2026-11-25): a UPI request sitting unanswered in the buyer's app is
 * listed by Razorpay as `created`, which this used to read as "nobody paid", releasing the
 * seats while the buyer could still approve it. An attempt the buyer can still complete is
 * not an abandoned cart. (The 2026-11-25 payment itself was a NEW attempt started after the
 * release, on a Checkout left open with no timeout - see `checkout-window.ts` and
 * `LateCaptureService` for what handles that.)
 */
export type CapturedPaymentVerdict =
  /** The provider has no payment for this order that can still succeed. Release is allowed. */
  | { kind: 'none' }
  /** The provider holds the buyer's money. The hold must NOT be released as abandoned. */
  | { kind: 'captured'; providerRef: string; amountMinor: number; currency: string }
  /**
   * An attempt that may still succeed: authorized and awaiting capture, or a UPI request the
   * buyer has not answered yet. Worth keeping the seats for, for a bounded time.
   */
  | { kind: 'in_progress'; providerRef: string; reason: string }
  /** We could not get an answer. Not evidence of no payment, so release is not permitted. */
  | { kind: 'unverifiable'; reason: string };

/** Provider payment states that mean the money has actually been taken. */
const SETTLED = new Set(['CAPTURED', 'SUCCEEDED']);

/**
 * Raw provider states of an attempt that has not finished. Razorpay: `created` is a payment
 * started and not yet authorized (a UPI collect or intent awaiting the buyer); `pending` is
 * not a payment status Razorpay documents, but is listed so a provider that uses it is safe.
 */
const UNFINISHED_RAW = new Set(['created', 'pending']);

/**
 * Classify an order from the payments the provider lists against it.
 *
 * `null` means the question could not be asked or answered - the adapter cannot look an
 * order up, or the call failed. That is `unverifiable`, deliberately distinct from an empty
 * list, which is a real answer meaning nobody paid.
 *
 * An order can carry several payment attempts (a failed card, then a successful UPI). Any
 * settled attempt makes the order paid, so the first settled one is what is returned; the
 * failed siblings are not evidence of anything. Failing that, any authorized or unfinished
 * attempt makes it in progress.
 */
export function verdictFromOrderPayments(
  payments: PaymentStatusResult[] | null,
  reason = 'provider could not be queried',
): CapturedPaymentVerdict {
  if (payments === null) return { kind: 'unverifiable', reason };
  const settled = payments.find((p) => SETTLED.has(p.status));
  if (settled) {
    return {
      kind: 'captured',
      providerRef: settled.providerRef,
      amountMinor: settled.amountMinor,
      currency: settled.currency,
    };
  }
  const authorized = payments.find((p) => p.status === 'AUTHORIZED');
  if (authorized) {
    return {
      kind: 'in_progress',
      providerRef: authorized.providerRef,
      reason: 'a payment is authorized and awaiting capture',
    };
  }
  const unfinished = payments.find(
    (p) => p.rawStatus !== undefined && UNFINISHED_RAW.has(p.rawStatus.toLowerCase()),
  );
  if (unfinished) {
    return {
      kind: 'in_progress',
      providerRef: unfinished.providerRef,
      reason: 'a payment was started and the buyer has not finished it yet',
    };
  }
  /*
    "Nobody paid" needs every attempt to be one that ended without taking money. A REFUNDED
    attempt took money (and gave it back), and a status word this code does not know may be a
    payment in any state. Neither is evidence of an abandoned cart, so neither may close the
    payment as FAILED. They are read as in progress: the seats are held for the in-flight grace,
    then released WITHOUT closing the payment, and the daily reconciliation lists it for a
    person. Owner rule (2026-12): "Provider timeouts, errors or unknown statuses never
    incorrectly mark payments failed."
  */
  const notEnded = payments.find((p) => !ENDED_WITHOUT_PAYMENT.has(p.status));
  if (notEnded) {
    return {
      kind: 'in_progress',
      providerRef: notEnded.providerRef,
      reason:
        notEnded.status === 'REFUNDED'
          ? 'a payment on this order was taken and refunded at the provider'
          : `the provider reports a status this check does not recognise (${notEnded.rawStatus ?? notEnded.status})`,
    };
  }
  return { kind: 'none' };
}

/** Attempt states that ended with no money taken. Only these add up to "nobody paid". */
const ENDED_WITHOUT_PAYMENT = new Set<string>(['FAILED', 'CANCELLED']);

/**
 * How long one order lookup may take. The Razorpay client is built without a timeout, so a
 * stalled call would otherwise stall the expiry sweep and the daily check. A lookup that runs
 * out is `unverifiable`, which never closes a payment.
 */
export const ORDER_LOOKUP_TIMEOUT_MS = 20_000;

/** Ask the provider for an order's payments, giving up after `ORDER_LOOKUP_TIMEOUT_MS`. */
export async function lookUpOrderPayments<T>(
  lookUp: () => Promise<T>,
  timeoutMs = ORDER_LOOKUP_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`order lookup timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([lookUp(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
