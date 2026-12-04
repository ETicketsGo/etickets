/**
 * The rules for following up a checkout the buyer cancelled while it was still open.
 *
 * Pure (no Nest, no Prisma), so the booking service can import the audit action without an
 * import cycle and every retry rule is a unit test (`cancelled-checkout-resolver.spec.ts`).
 */

/**
 * The audit action that marks a cancelled booking's payment as awaiting reconciliation: the
 * buyer cancelled, and the provider gave no definite answer (an attempt still running, a
 * timeout, an error). One entry per attempt, so the entries ARE the retry counter: no new
 * column, no migration.
 */
export const CHECKOUT_AWAITING_RECONCILIATION = 'PAYMENT_CHECKOUT_AWAITING_RECONCILIATION';

/** How far back a cancelled booking's open payment is still retried automatically. */
export const CANCELLED_CHECKOUT_WINDOW_DAYS = 7;

/**
 * At most this many provider questions per payment (the cancel's own counts as the first).
 * With the delays below that spans about a day, which outlasts both a Razorpay attempt
 * (failed after about 15 minutes unanswered) and a Stripe Checkout Session (24 hours at most).
 * After that the daily payment reconciliation report keeps showing it to a person.
 */
export const CANCELLED_CHECKOUT_MAX_ATTEMPTS = 12;

/** Longest wait between two questions. */
const MAX_DELAY_MS = 6 * 60 * 60_000;

/** Wait after `attempts` unanswered questions: 1, 2, 4 ... minutes, at most six hours. */
export function cancelledCheckoutRetryDelayMs(attempts: number): number {
  return Math.min(MAX_DELAY_MS, 2 ** Math.max(0, attempts - 1) * 60_000);
}

/**
 * Whether to ask the provider about this payment now.
 *
 * `due` - ask. `wait` - asked too recently. `exhausted` - the retries are used up; it is left
 * for a person through the daily report.
 */
export function cancelledCheckoutRetryState(
  attempts: number,
  lastAttemptAt: Date | null,
  now: Date,
): 'due' | 'wait' | 'exhausted' {
  if (attempts >= CANCELLED_CHECKOUT_MAX_ATTEMPTS) return 'exhausted';
  if (!lastAttemptAt || attempts <= 0) return 'due';
  return now.getTime() >= lastAttemptAt.getTime() + cancelledCheckoutRetryDelayMs(attempts)
    ? 'due'
    : 'wait';
}
