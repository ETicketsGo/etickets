import {
  ALL_PAYMENT_STATUSES,
  PAID_PAYMENT_STATUSES,
  PAYMENT_OUTCOMES,
  PaymentFailureCode,
  paymentOutcome,
  reachedGatewayOf,
} from '@eticketsgo/shared-types';
import { CAPTURED_PAYMENT_STATUSES } from '../../payouts/provider-funds.service';
import {
  paymentOutcomeSql,
  paymentOutcomeWhere,
  tallyPaymentOutcomes,
  type PaymentOutcomeFactRow,
} from './payment-outcome.query';

interface Row {
  status: string;
  failureCode: string | null;
  providerRef: string | null;
  providerOrderId: string | null;
  booking: { status: string };
}

/**
 * Just enough of Prisma's `where` semantics to evaluate what `paymentOutcomeWhere` produces:
 * AND, OR, equality to null, `in`, `notIn` and `not: null`. SQL's NULL rules included: `in`
 * and `notIn` never match NULL.
 */
function matches(where: Record<string, unknown>, row: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return (cond as object[]).every((w) => matches(w as never, row));
    if (key === 'OR') return (cond as object[]).some((w) => matches(w as never, row));
    const value = row[key];
    if (cond === null) return value === null;
    if (typeof cond !== 'object') return value === cond;
    const c = cond as Record<string, unknown>;
    if (!('in' in c) && !('notIn' in c) && !('not' in c)) {
      return matches(c, value as Record<string, unknown>);
    }
    if ('in' in c && (value === null || !(c.in as unknown[]).includes(value))) return false;
    if ('notIn' in c && (value === null || (c.notIn as unknown[]).includes(value))) return false;
    if ('not' in c && c.not === null && value === null) return false;
    return true;
  });
}

const CODES: (string | null)[] = [null, ...Object.values(PaymentFailureCode), 'BAD_REQUEST_ERROR'];
const BOOKINGS = ['PENDING_PAYMENT', 'CONFIRMED', 'REFUNDED', 'CANCELLED', 'EXPIRED'];

function* grid(): Generator<Row> {
  for (const status of ALL_PAYMENT_STATUSES)
    for (const failureCode of CODES)
      for (const bookingStatus of BOOKINGS)
        for (const [providerRef, providerOrderId] of [
          [null, null],
          ['pay_1', null],
          [null, 'order_1'],
          ['pay_1', 'order_1'],
        ])
          yield {
            status,
            failureCode,
            providerRef,
            providerOrderId,
            booking: { status: bookingStatus },
          };
}

describe('payment outcome queries', () => {
  it('the Prisma where selects exactly the rows the classifier puts in each outcome', () => {
    for (const row of grid()) {
      const expected = paymentOutcome({
        status: row.status,
        failureCode: row.failureCode,
        bookingStatus: row.booking.status,
        reachedGateway: reachedGatewayOf(row),
      });
      const selected = PAYMENT_OUTCOMES.filter((o) =>
        matches(paymentOutcomeWhere(o) as never, row as never),
      );
      expect({ row, selected }).toEqual({ row, selected: [expected] });
    }
  });

  it('writes NULL-safe SQL for "not one of these codes"', () => {
    expect(paymentOutcomeSql('PAYMENT_FAILED')).toBe(
      '((p.status::text IN (\'FAILED\') AND (p."failureCode" IS NOT NULL AND p."failureCode" NOT IN ' +
        "('CHECKOUT_ABANDONED', 'CHECKOUT_CANCELLED', 'LATE_CAPTURE_REFUNDED', 'CAPTURED_ON_UNPAYABLE_BOOKING')))" +
        ' OR (p.status::text IN (\'FAILED\') AND p."failureCode" IS NULL AND ' +
        '(p."providerRef" IS NOT NULL OR p."providerOrderId" IS NOT NULL)))',
    );
    expect(paymentOutcomeSql('IN_PROGRESS', { payment: 'pay', booking: 'bk' })).toBe(
      "((pay.status::text IN ('REQUIRES_PAYMENT', 'PROCESSING', 'AUTHORIZED') AND " +
        '(pay."failureCode" IS NULL OR pay."failureCode" NOT IN (\'CAPTURED_ON_UNPAYABLE_BOOKING\')) AND ' +
        "(bk.status::text IS NULL OR bk.status::text NOT IN ('CANCELLED', 'EXPIRED'))))",
    );
  });

  it('renders a SQL condition for every outcome', () => {
    for (const o of PAYMENT_OUTCOMES) expect(paymentOutcomeSql(o)).toMatch(/^\(\(.*\)\)$/);
  });

  it('keeps abandoned and cancelled checkouts out of the failure count', () => {
    const rows: (PaymentOutcomeFactRow & { currency: string | null })[] = [
      {
        currency: 'INR',
        status: 'FAILED',
        failureCode: null,
        bookingStatus: 'EXPIRED',
        unopened: false,
        count: 2n,
      },
      {
        currency: 'INR',
        status: 'FAILED',
        failureCode: 'CHECKOUT_ABANDONED',
        bookingStatus: 'EXPIRED',
        unopened: false,
        count: 5n,
      },
      {
        currency: 'INR',
        status: 'FAILED',
        failureCode: 'CHECKOUT_CANCELLED',
        bookingStatus: 'CANCELLED',
        unopened: false,
        count: 3,
      },
      {
        currency: 'INR',
        status: 'FAILED',
        failureCode: null,
        bookingStatus: 'EXPIRED',
        unopened: true,
        count: 7,
      },
      {
        currency: 'INR',
        status: 'FAILED',
        failureCode: null,
        bookingStatus: 'CANCELLED',
        unopened: true,
        count: 1,
      },
      {
        currency: 'INR',
        status: 'FAILED',
        failureCode: 'LATE_CAPTURE_REFUNDED',
        bookingStatus: 'EXPIRED',
        unopened: false,
        count: 1,
      },
      {
        currency: 'INR',
        status: 'PROCESSING',
        failureCode: null,
        bookingStatus: 'CANCELLED',
        unopened: false,
        count: 4,
      },
      {
        currency: 'INR',
        status: 'SUCCEEDED',
        failureCode: null,
        bookingStatus: 'CONFIRMED',
        unopened: false,
        count: 10,
      },
      {
        currency: 'USD',
        status: 'FAILED',
        failureCode: null,
        bookingStatus: 'EXPIRED',
        unopened: false,
        count: 1,
      },
      {
        currency: null,
        status: 'FAILED',
        failureCode: null,
        bookingStatus: 'EXPIRED',
        unopened: false,
        count: 99,
      },
    ];
    const t = tallyPaymentOutcomes(rows, (r) => r.currency);
    expect(t.get('INR')).toEqual({
      PAID: 10,
      PAYMENT_FAILED: 2,
      CHECKOUT_ABANDONED: 12,
      CHECKOUT_CANCELLED: 4,
      LATE_CAPTURE_REFUNDED: 1,
      AWAITING_RECONCILIATION: 4,
      IN_PROGRESS: 0,
      VOIDED: 0,
    });
    expect(t.get('USD')?.PAYMENT_FAILED).toBe(1);
    expect(t.has('null')).toBe(false);
  });

  it('calls PAID exactly the statuses settlement counts as captured', () => {
    // Reporting declares its own copy so it never imports settlement; this keeps them equal.
    expect([...PAID_PAYMENT_STATUSES].sort()).toEqual([...CAPTURED_PAYMENT_STATUSES].sort());
  });
});
