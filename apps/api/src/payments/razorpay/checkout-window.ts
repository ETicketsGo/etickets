/**
 * How long a Razorpay Checkout may stay open for a booking hold.
 *
 * ── THE INCIDENT ────────────────────────────────────────────────────────────────────
 * 2026-11-25: the buyer's first UPI attempt failed; Checkout stayed open (no `timeout`), the
 * hold lapsed and the seats were released at 14:51 UTC, and at 14:54 the buyer started a NEW
 * attempt on the same still-payable order. Razorpay captured it within seconds; no ticket was
 * issued. A Checkout closed 30 seconds before the hold would have refused that attempt.
 *
 * ── WHAT RAZORPAY CAN AND CANNOT DO (docs checked 2026-11-25) ───────────────────────
 * - Checkout `timeout` (seconds; web, Android, iOS, React Native): "After the specified time
 *   limit, the customer will not be able to use Checkout." It is a client-side timer, and the
 *   docs warn browsers may pause it in a background tab. Nothing says it cancels a UPI request
 *   already sent to the buyer's app.
 * - Orders have no expiry and no close or cancel endpoint (update changes `notes` only).
 * - A late authorization is polled for up to 3 days and auto-captured by default.
 *
 * So this timeout is the FIRST line, not the guarantee. The server still keeps the seats
 * while an attempt is in flight (`PendingPaymentRecoveryService`), and a capture that lands
 * after release is restored or refunded (`LateCaptureService`).
 *
 * ── THE NUMBERS ──────────────────────────────────────────────────────────────────────
 * The Checkout closes SAFETY_BUFFER_SECONDS before the hold does, so a payment finished on the
 * last second still reaches us while the seats are ours. Below MIN_CHECKOUT_SECONDS there is
 * not time to pay by any method, and opening a gateway the buyer cannot finish only creates an
 * order that can be paid after the seats are gone - so it is refused.
 */
export const SAFETY_BUFFER_SECONDS = 30;
export const MIN_CHECKOUT_SECONDS = 60;

/**
 * Seconds the Checkout may stay open, or 0 when there is too little hold left to open one.
 * Pure; `now` is a parameter so the boundaries are testable.
 */
export function checkoutTimeoutSeconds(holdExpiresAt: Date, now: Date = new Date()): number {
  const left = Math.floor((holdExpiresAt.getTime() - now.getTime()) / 1000) - SAFETY_BUFFER_SECONDS;
  return left >= MIN_CHECKOUT_SECONDS ? left : 0;
}
