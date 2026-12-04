/**
 * What became of a payment, for reports, dashboards and filters. Reporting only.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
 * ADR-055 closes a checkout nobody paid as FAILED and puts the reason in `failureCode`. So the
 * word FAILED now covers a declined card, a buyer who walked away, a buyer who pressed cancel and
 * a late capture that was refunded. Every screen that counted FAILED as "payment failures"
 * started counting abandoned checkouts as gateway failures. This is the one place that splits
 * them, so every count, filter and label agrees.
 *
 * ── WHAT THIS DOES NOT DO ──────────────────────────────────────────────────────────
 * It decides nothing about money. Settlement, payouts and provider funds keep reading
 * `CAPTURED_PAYMENT_STATUSES` in the API. The payment's stored status is never changed.
 *
 * ── ONE TABLE, THREE READERS ───────────────────────────────────────────────────────
 * The rules are data (`PAYMENT_OUTCOME_RULES`), not a chain of `if`s:
 *   - `paymentOutcome()` evaluates them for one row (lists, and rows grouped in memory);
 *   - the API renders the same table into a Prisma `where` and a SQL condition for filters.
 * A test checks that every combination of inputs matches exactly one outcome, so a rule cannot
 * overlap another or leave a row uncounted.
 */

/** `Payment.failureCode` values written by the platform (free text in the database). */
export const PaymentFailureCode = {
  /** The hold expired and the provider confirmed nobody paid. */
  CHECKOUT_ABANDONED: 'CHECKOUT_ABANDONED',
  /** The buyer cancelled and the provider confirmed nobody paid. */
  CHECKOUT_CANCELLED: 'CHECKOUT_CANCELLED',
  /** Captured after the booking ended and refunded in full by the late-capture workflow. */
  LATE_CAPTURE_REFUNDED: 'LATE_CAPTURE_REFUNDED',
  /** Captured on a booking that can no longer be paid; the late-capture workflow is on it. */
  CAPTURED_ON_UNPAYABLE_BOOKING: 'CAPTURED_ON_UNPAYABLE_BOOKING',
} as const;

export const PAYMENT_OUTCOMES = [
  'PAID',
  'PAYMENT_FAILED',
  'CHECKOUT_ABANDONED',
  'CHECKOUT_CANCELLED',
  'LATE_CAPTURE_REFUNDED',
  'AWAITING_RECONCILIATION',
  'IN_PROGRESS',
  'VOIDED',
] as const;
export type PaymentOutcome = (typeof PAYMENT_OUTCOMES)[number];

/** Plain words for each outcome, used beside the status on every screen. */
export const PAYMENT_OUTCOME_LABELS: Record<PaymentOutcome, string> = {
  PAID: 'Paid',
  PAYMENT_FAILED: 'Payment failed',
  CHECKOUT_ABANDONED: 'Checkout abandoned',
  CHECKOUT_CANCELLED: 'Cancelled by buyer',
  LATE_CAPTURE_REFUNDED: 'Paid late, refunded',
  AWAITING_RECONCILIATION: 'Awaiting reconciliation',
  IN_PROGRESS: 'In progress',
  VOIDED: 'Voided',
};

/** One sentence per outcome, for a hint or a tooltip. */
export const PAYMENT_OUTCOME_HINTS: Record<PaymentOutcome, string> = {
  PAID: 'The provider took the money. Later refunds do not change this.',
  PAYMENT_FAILED: 'The provider refused or failed the payment, for example a declined card.',
  CHECKOUT_ABANDONED: 'The hold ran out and nobody paid. Not a provider failure.',
  CHECKOUT_CANCELLED: 'The buyer cancelled and nobody paid. Not a provider failure.',
  LATE_CAPTURE_REFUNDED:
    'Money arrived after the booking ended and was refunded in full. Nothing was sold.',
  AWAITING_RECONCILIATION:
    'The booking ended but the payment is still open, or money arrived late. Being checked with the provider.',
  IN_PROGRESS: 'The checkout is still open.',
  VOIDED: 'An authorisation was released. No money was taken.',
};

/** The outcomes a failure rate or a "payment failures" count may include. Only one. */
export function isGatewayFailure(outcome: PaymentOutcome): boolean {
  return outcome === 'PAYMENT_FAILED';
}

/** Checkouts that ended with nobody paying, for a reason other than the provider. */
export function isUnpaidCheckout(outcome: PaymentOutcome): boolean {
  return outcome === 'CHECKOUT_ABANDONED' || outcome === 'CHECKOUT_CANCELLED';
}

/* ── The rules ──────────────────────────────────────────────────────────────────── */

/** Every `Payment.status` the database holds, including the two the shared enum omits. */
export const ALL_PAYMENT_STATUSES = [
  'REQUIRES_PAYMENT',
  'PROCESSING',
  'AUTHORIZED',
  'SUCCEEDED',
  'FAILED',
  'VOIDED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
] as const;

/**
 * The statuses this module calls PAID. The same three as the API's `CAPTURED_PAYMENT_STATUSES`
 * (a test there holds them equal), declared again here so reporting never imports settlement.
 */
export const PAID_PAYMENT_STATUSES = ['SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED'] as const;
/** A payment nobody has closed yet. */
export const OPEN_PAYMENT_STATUSES = ['REQUIRES_PAYMENT', 'PROCESSING', 'AUTHORIZED'] as const;
/** A booking that can no longer be paid. */
export const ENDED_BOOKING_STATUSES = ['CANCELLED', 'EXPIRED'] as const;

const CODE = PaymentFailureCode;
/** The codes that say a FAILED payment was not a provider failure. */
const PLATFORM_CODES = [
  CODE.CHECKOUT_ABANDONED,
  CODE.CHECKOUT_CANCELLED,
  CODE.LATE_CAPTURE_REFUNDED,
  CODE.CAPTURED_ON_UNPAYABLE_BOOKING,
] as const;

/**
 * A condition on one column. `notIn` matches NULL too (SQL's `NOT IN` does not, so renderers
 * must add `OR column IS NULL`); `notInNonNull` does not match NULL.
 */
export type OutcomeValueTest =
  | { in: readonly string[] }
  | { notIn: readonly string[] }
  | { notInNonNull: readonly string[] }
  | { isNull: true }
  | { isNull: false };

/** All tests must hold. A column not named is not tested. */
export interface OutcomeClause {
  status: readonly string[];
  failureCode?: OutcomeValueTest;
  /** Tested against the payment's booking. Every payment has one. */
  bookingStatus?: OutcomeValueTest;
  /**
   * Whether the checkout was ever created at a provider: `providerRef` or `providerOrderId` set.
   * The platform writes them, with PROCESSING, when it opens the checkout at the gateway; a
   * payment with neither was never seen by any provider.
   */
  reachedGateway?: boolean;
}

/**
 * Each outcome is the OR of its clauses. Exactly one outcome matches any payment
 * (`payment-outcome.spec.ts` checks every combination).
 *
 * Why each rule is what it is:
 *  - PAID: the three captured statuses, refunded or not. A refund does not unmake a payment.
 *  - AWAITING_RECONCILIATION: money captured on an unpayable booking that the late-capture
 *    workflow has not refunded yet, or a payment still open on a booking that has ended
 *    (`PAYMENT_CHECKOUT_AWAITING_RECONCILIATION`).
 *  - CHECKOUT_ABANDONED / CHECKOUT_CANCELLED: the ADR-055 codes, and also a FAILED payment the
 *    buyer never took to a gateway (no provider reference, no provider order, no code). Expiry and cancel close
 *    those with the booking and write no code; no provider was involved, so it cannot be a
 *    provider failure. It is CANCELLED when its booking was cancelled, else ABANDONED.
 *  - PAYMENT_FAILED: every other FAILED payment - a gateway said no.
 */
export const PAYMENT_OUTCOME_RULES: Record<PaymentOutcome, readonly OutcomeClause[]> = {
  PAID: [{ status: PAID_PAYMENT_STATUSES }],
  VOIDED: [{ status: ['VOIDED'] }],
  AWAITING_RECONCILIATION: [
    {
      status: [...OPEN_PAYMENT_STATUSES, 'FAILED'],
      failureCode: { in: [CODE.CAPTURED_ON_UNPAYABLE_BOOKING] },
    },
    {
      status: OPEN_PAYMENT_STATUSES,
      failureCode: { notIn: [CODE.CAPTURED_ON_UNPAYABLE_BOOKING] },
      bookingStatus: { in: ENDED_BOOKING_STATUSES },
    },
  ],
  IN_PROGRESS: [
    {
      status: OPEN_PAYMENT_STATUSES,
      failureCode: { notIn: [CODE.CAPTURED_ON_UNPAYABLE_BOOKING] },
      bookingStatus: { notIn: ENDED_BOOKING_STATUSES },
    },
  ],
  CHECKOUT_ABANDONED: [
    { status: ['FAILED'], failureCode: { in: [CODE.CHECKOUT_ABANDONED] } },
    {
      status: ['FAILED'],
      failureCode: { isNull: true },
      reachedGateway: false,
      bookingStatus: { notIn: ['CANCELLED'] },
    },
  ],
  CHECKOUT_CANCELLED: [
    { status: ['FAILED'], failureCode: { in: [CODE.CHECKOUT_CANCELLED] } },
    {
      status: ['FAILED'],
      failureCode: { isNull: true },
      reachedGateway: false,
      bookingStatus: { in: ['CANCELLED'] },
    },
  ],
  LATE_CAPTURE_REFUNDED: [
    { status: ['FAILED'], failureCode: { in: [CODE.LATE_CAPTURE_REFUNDED] } },
  ],
  PAYMENT_FAILED: [
    { status: ['FAILED'], failureCode: { notInNonNull: PLATFORM_CODES } },
    // Reached a gateway and failed there - a provider failure even if the booking was later
    // cancelled or expired.
    { status: ['FAILED'], failureCode: { isNull: true }, reachedGateway: true },
  ],
};

/** What the classifier reads from a payment. */
export interface PaymentOutcomeInput {
  status: string;
  failureCode?: string | null;
  /**
   * The payment's booking status. Leave it out only when it is not at hand: a payment still open
   * then reads IN_PROGRESS rather than AWAITING_RECONCILIATION.
   */
  bookingStatus?: string | null;
  /**
   * Whether the checkout was created at a provider (`providerRef` or `providerOrderId` set; see
   * `reachedGatewayOf`). Leave it out only when it is not at hand: it is then taken as true, so
   * an unopened checkout reads PAYMENT_FAILED, as it did before this module.
   */
  reachedGateway?: boolean;
}

/** Whether a payment row was ever created at a provider. */
export function reachedGatewayOf(payment: {
  providerRef?: string | null;
  providerOrderId?: string | null;
}): boolean {
  return Boolean(payment.providerRef) || Boolean(payment.providerOrderId);
}

function holds(test: OutcomeValueTest | undefined, value: string | null | undefined): boolean {
  if (!test) return true;
  const v = value ?? null;
  if ('in' in test) return v !== null && test.in.includes(v);
  if ('notIn' in test) return v === null || !test.notIn.includes(v);
  if ('notInNonNull' in test) return v !== null && !test.notInNonNull.includes(v);
  return test.isNull ? v === null : v !== null;
}

/** Whether one clause matches. Exported for the API's tests of its SQL and Prisma renderings. */
export function clauseMatches(clause: OutcomeClause, input: PaymentOutcomeInput): boolean {
  if (!clause.status.includes(input.status)) return false;
  if (!holds(clause.failureCode, input.failureCode)) return false;
  // An unknown booking status is not "ended" and not "cancelled".
  if (clause.bookingStatus && !holds(clause.bookingStatus, input.bookingStatus ?? null)) {
    return false;
  }
  if (clause.reachedGateway !== undefined) {
    // Unknown is taken as reached - see `PaymentOutcomeInput.reachedGateway`.
    if (clause.reachedGateway !== (input.reachedGateway ?? true)) return false;
  }
  return true;
}

/**
 * The outcome of one payment.
 *
 * A status this module does not know (a new enum value) reads IN_PROGRESS: never a failure, and
 * never money, until somebody adds a rule for it.
 */
export function paymentOutcome(input: PaymentOutcomeInput): PaymentOutcome {
  for (const outcome of PAYMENT_OUTCOMES) {
    if (PAYMENT_OUTCOME_RULES[outcome].some((c) => clauseMatches(c, input))) return outcome;
  }
  return 'IN_PROGRESS';
}

/** A zero for every outcome, to add counts into. */
export function emptyOutcomeCounts(): Record<PaymentOutcome, number> {
  return Object.fromEntries(PAYMENT_OUTCOMES.map((o) => [o, 0])) as Record<PaymentOutcome, number>;
}

/** Whether a string is an outcome, for validating a query parameter. */
export function isPaymentOutcome(value: unknown): value is PaymentOutcome {
  return typeof value === 'string' && (PAYMENT_OUTCOMES as readonly string[]).includes(value);
}

/**
 * Whether a screen showing the payment's status must also show its outcome, because the status
 * alone misleads: FAILED (which also means "nobody paid" and "paid late, refunded") and a
 * payment still open on a booking that has ended.
 */
export function outcomeNeedsExplaining(status: string, outcome: PaymentOutcome): boolean {
  return status === 'FAILED' || outcome === 'AWAITING_RECONCILIATION';
}
