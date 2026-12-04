import { describe, expect, it } from 'vitest';
import {
  ALL_PAYMENT_STATUSES,
  PAYMENT_OUTCOMES,
  PAYMENT_OUTCOME_LABELS,
  PAYMENT_OUTCOME_RULES,
  PaymentFailureCode,
  clauseMatches,
  isGatewayFailure,
  isPaymentOutcome,
  outcomeNeedsExplaining,
  paymentOutcome,
  reachedGatewayOf,
  type PaymentOutcomeInput,
} from './payment-outcome';

const CODES = [null, ...Object.values(PaymentFailureCode), 'SOME_GATEWAY_CODE'];
const BOOKINGS = [
  'PENDING_PAYMENT',
  'CONFIRMED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
  'CANCELLED',
  'EXPIRED',
  'DISPUTED',
];
const REACHED = [false, true];

/** Every combination the database can hold. */
function* grid(): Generator<PaymentOutcomeInput> {
  for (const status of ALL_PAYMENT_STATUSES)
    for (const failureCode of CODES)
      for (const bookingStatus of BOOKINGS)
        for (const reachedGateway of REACHED)
          yield { status, failureCode, bookingStatus, reachedGateway };
}

describe('paymentOutcome', () => {
  it('matches exactly one rule for every combination the database can hold', () => {
    for (const input of grid()) {
      const matched = PAYMENT_OUTCOMES.filter((o) =>
        PAYMENT_OUTCOME_RULES[o].some((c) => clauseMatches(c, input)),
      );
      expect({ input, matched }).toEqual({ input, matched: [paymentOutcome(input)] });
    }
  });

  it('reads the three captured statuses as paid, refunded or not', () => {
    for (const status of ['SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED']) {
      expect(paymentOutcome({ status, bookingStatus: 'REFUNDED' })).toBe('PAID');
    }
  });

  it('splits FAILED by the reason ADR-055 writes', () => {
    const failed = (failureCode: string | null, extra: Partial<PaymentOutcomeInput> = {}) =>
      paymentOutcome({ status: 'FAILED', failureCode, reachedGateway: true, ...extra });
    expect(failed('CHECKOUT_ABANDONED')).toBe('CHECKOUT_ABANDONED');
    expect(failed('CHECKOUT_CANCELLED')).toBe('CHECKOUT_CANCELLED');
    expect(failed('LATE_CAPTURE_REFUNDED')).toBe('LATE_CAPTURE_REFUNDED');
    expect(failed('CAPTURED_ON_UNPAYABLE_BOOKING')).toBe('AWAITING_RECONCILIATION');
    expect(failed(null)).toBe('PAYMENT_FAILED');
    expect(failed('BAD_REQUEST_ERROR')).toBe('PAYMENT_FAILED');
  });

  it('never calls a checkout nobody took to a gateway a provider failure', () => {
    // What expiry and cancel write for a REQUIRES_PAYMENT payment: FAILED, no code, no ids.
    const unopened = { status: 'FAILED', failureCode: null, reachedGateway: false };
    expect(paymentOutcome({ ...unopened, bookingStatus: 'EXPIRED' })).toBe('CHECKOUT_ABANDONED');
    expect(paymentOutcome({ ...unopened, bookingStatus: 'CANCELLED' })).toBe('CHECKOUT_CANCELLED');
    expect(paymentOutcome(unopened)).toBe('CHECKOUT_ABANDONED');
  });

  it('keeps a gateway failure a failure when the booking was later cancelled or expired', () => {
    for (const bookingStatus of ['CANCELLED', 'EXPIRED']) {
      expect(
        paymentOutcome({
          status: 'FAILED',
          failureCode: null,
          reachedGateway: true,
          bookingStatus,
        }),
      ).toBe('PAYMENT_FAILED');
    }
  });

  it('reads a payment with either provider id as having reached the gateway', () => {
    expect(reachedGatewayOf({ providerRef: null, providerOrderId: null })).toBe(false);
    expect(reachedGatewayOf({ providerRef: 'pi_1', providerOrderId: null })).toBe(true);
    expect(reachedGatewayOf({ providerRef: null, providerOrderId: 'order_1' })).toBe(true);
  });

  it('keeps the old reading when the gateway facts are not at hand', () => {
    expect(paymentOutcome({ status: 'FAILED', bookingStatus: 'EXPIRED' })).toBe('PAYMENT_FAILED');
  });

  it('reads a payment still open on an ended booking as awaiting reconciliation', () => {
    for (const status of ['PROCESSING', 'AUTHORIZED', 'REQUIRES_PAYMENT']) {
      expect(paymentOutcome({ status, bookingStatus: 'CANCELLED' })).toBe(
        'AWAITING_RECONCILIATION',
      );
      expect(paymentOutcome({ status, bookingStatus: 'EXPIRED' })).toBe('AWAITING_RECONCILIATION');
      expect(paymentOutcome({ status, bookingStatus: 'PENDING_PAYMENT' })).toBe('IN_PROGRESS');
      // Booking status not at hand: open, not yet a question for anybody.
      expect(paymentOutcome({ status })).toBe('IN_PROGRESS');
    }
    expect(
      paymentOutcome({
        status: 'PROCESSING',
        failureCode: 'CAPTURED_ON_UNPAYABLE_BOOKING',
        bookingStatus: 'EXPIRED',
      }),
    ).toBe('AWAITING_RECONCILIATION');
  });

  it('reads VOIDED and unknown statuses as neither money nor failure', () => {
    expect(paymentOutcome({ status: 'VOIDED' })).toBe('VOIDED');
    expect(paymentOutcome({ status: 'SOMETHING_NEW' })).toBe('IN_PROGRESS');
  });

  it('counts only provider failures as failures', () => {
    expect(PAYMENT_OUTCOMES.filter(isGatewayFailure)).toEqual(['PAYMENT_FAILED']);
  });

  it('labels every outcome in plain ASCII', () => {
    for (const o of PAYMENT_OUTCOMES) {
      expect(PAYMENT_OUTCOME_LABELS[o]).toMatch(/^[\x20-\x7E]+$/);
      expect(isPaymentOutcome(o)).toBe(true);
    }
    expect(isPaymentOutcome('FAILED')).toBe(false);
  });
});

describe('outcomeNeedsExplaining', () => {
  it('explains every FAILED payment and an open payment on an ended booking', () => {
    expect(outcomeNeedsExplaining('FAILED', 'CHECKOUT_ABANDONED')).toBe(true);
    expect(outcomeNeedsExplaining('FAILED', 'PAYMENT_FAILED')).toBe(true);
    expect(outcomeNeedsExplaining('PROCESSING', 'AWAITING_RECONCILIATION')).toBe(true);
    expect(outcomeNeedsExplaining('SUCCEEDED', 'PAID')).toBe(false);
    expect(outcomeNeedsExplaining('PROCESSING', 'IN_PROGRESS')).toBe(false);
  });
});
