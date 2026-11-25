/**
 * Razorpay Checkout's clock, kept in step with the seat hold (2026-11-25).
 *
 * The server sends `timeoutSeconds`: the hold left, less a safety margin. Checkout is given it as
 * `timeout`, so the gateway closes before the seats are released, and a payment page with too
 * little hold left does not open the gateway at all - it asks the buyer to start again.
 *
 * Razorpay documents `timeout` as client-side ("After the specified time limit, the customer will
 * not be able to use Checkout"); it does not promise to stop a UPI request already in the buyer's
 * app. That case is the server's: it keeps the seats while an attempt is in flight, and restores
 * or refunds a payment that arrives later.
 */

/** Below this many seconds of hold, the pay button asks the buyer to start again instead. */
export const MIN_SECONDS_TO_PAY = 90;

/** The `timeout` option for Checkout, or nothing when the API did not send one (older API). */
export function razorpayTimeoutOption(timeoutSeconds?: number): { timeout?: number } {
  return typeof timeoutSeconds === 'number' && timeoutSeconds > 0
    ? { timeout: timeoutSeconds }
    : {};
}

/**
 * Whether Checkout closed because its time ran out rather than because the buyer closed it.
 * One second of slack: the timer and `ondismiss` do not fire in the same tick.
 */
export function closedByTimeout(openedAt: number, timeoutSeconds: number | undefined, now: number) {
  return typeof timeoutSeconds === 'number' && timeoutSeconds > 0
    ? now - openedAt >= timeoutSeconds * 1000 - 1000
    : false;
}
