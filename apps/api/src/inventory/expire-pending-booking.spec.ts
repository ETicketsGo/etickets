import { BookingStatus, PaymentStatus } from '@eticketsgo/shared-types';
import { cancelPendingBooking, expirePendingBooking } from './expire-pending-booking';

/**
 * Giving an unpaid booking's stock back, exactly once.
 *
 * The expiry sweep and the buyer's own cancellation share one release. What these pin is the
 * order that makes it safe: the conditional status change runs first, and a caller that did not
 * win it releases nothing — so a double-click, or a sweep racing a cancellation, can never hand
 * the same seats back twice.
 */
function setup(claimCount = 1) {
  const calls: string[] = [];
  const tx = {
    booking: {
      updateMany: jest.fn(async () => {
        calls.push('claim');
        return { count: claimCount };
      }),
    },
    payment: {
      updateMany: jest.fn(async () => {
        calls.push('payment');
        return { count: 1 };
      }),
    },
  };
  const strategy = {
    release: jest.fn(async () => {
      calls.push('release');
    }),
  };
  const deps = {
    inventory: { forSeating: jest.fn().mockReturnValue(strategy) },
    addOnInventory: {
      release: jest.fn(async () => {
        calls.push('addOnRelease');
      }),
    },
  };
  const booking = {
    id: 'bk-1',
    eventSessionId: 'sess-1',
    holdExpiresAt: new Date('2026-09-12T10:00:00Z'),
    seatBased: true,
    items: [
      { ticketTypeId: 'tt-1', addOnId: null, quantity: 2 },
      { ticketTypeId: null, addOnId: 'ao-1', quantity: 1 },
    ],
  };
  return { tx, strategy, deps, booking, calls };
}

describe('expirePendingBooking', () => {
  it('claims a lapsed booking as EXPIRED before releasing anything', async () => {
    const { tx, deps, booking, calls } = setup();
    const lapsedBefore = new Date('2026-09-12T10:05:00Z');
    await expect(
      expirePendingBooking(tx as never, booking, deps as never, lapsedBefore),
    ).resolves.toBe(true);
    expect(tx.booking.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'bk-1',
        status: BookingStatus.PENDING_PAYMENT,
        holdExpiresAt: { lt: lapsedBefore },
      },
      data: expect.objectContaining({ status: BookingStatus.EXPIRED }),
    });
    expect(calls).toEqual(['claim', 'release', 'addOnRelease', 'payment']);
  });
});

describe('cancelPendingBooking', () => {
  it('claims the booking as CANCELLED whatever its timer says, then releases its stock', async () => {
    const { tx, strategy, deps, booking, calls } = setup();
    await expect(cancelPendingBooking(tx as never, booking, deps as never)).resolves.toBe(true);
    expect(tx.booking.updateMany).toHaveBeenCalledWith({
      where: { id: 'bk-1', status: BookingStatus.PENDING_PAYMENT },
      data: expect.objectContaining({ status: BookingStatus.CANCELLED }),
    });
    expect(deps.inventory.forSeating).toHaveBeenCalledWith(true);
    expect(strategy.release).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        bookingId: 'bk-1',
        lines: [{ ticketTypeId: 'tt-1', quantity: 2 }],
      }),
    );
    // Only an unopened payment is failed; one already at the gateway is left for its webhook.
    expect(tx.payment.updateMany).toHaveBeenCalledWith({
      where: { bookingId: 'bk-1', status: PaymentStatus.REQUIRES_PAYMENT },
      data: { status: PaymentStatus.FAILED },
    });
    expect(calls).toEqual(['claim', 'release', 'addOnRelease', 'payment']);
  });

  it('releases nothing when another caller moved the booking first', async () => {
    const { tx, deps, booking, calls } = setup(0);
    await expect(cancelPendingBooking(tx as never, booking, deps as never)).resolves.toBe(false);
    expect(calls).toEqual(['claim']);
  });
});

/*
  2026-12: an abandoned gateway checkout stayed PROCESSING for ever, because the release only
  closed REQUIRES_PAYMENT. It is now closed, but ONLY on the provider's word that nobody paid
  (the expiry guard's evidence). A lapsed hold on its own is never treated as a failed payment.
*/
describe('closing an abandoned checkout on expiry', () => {
  const evidence = {
    provider: 'razorpay',
    providerOrderId: 'order_ABC',
    checkedAt: new Date('2026-12-04T01:00:00Z'),
  };
  const withAudit = (closed = 1) => {
    const s = setup();
    s.tx.payment.updateMany = jest.fn(async (args: { where: { status: string } }) => {
      s.calls.push(`payment:${args.where.status}`);
      return { count: args.where.status === PaymentStatus.PROCESSING ? closed : 1 };
    }) as never;
    (s.tx as Record<string, unknown>).auditLog = {
      create: jest.fn(async () => {
        s.calls.push('audit');
        return {};
      }),
    };
    return s;
  };

  it('without the provider evidence, a PROCESSING payment is left exactly as it is', async () => {
    const { tx, deps, booking } = withAudit();
    await expirePendingBooking(tx as never, booking, deps as never, new Date());
    const where = tx.payment.updateMany.mock.calls.map(
      (c: unknown[]) => (c[0] as never as { where: { status: string } }).where.status,
    );
    expect(where).toEqual([PaymentStatus.REQUIRES_PAYMENT]);
    expect(
      (tx as unknown as { auditLog: { create: jest.Mock } }).auditLog.create,
    ).not.toHaveBeenCalled();
  });

  it('with it, closes only that provider order as FAILED / CHECKOUT_ABANDONED and audits it', async () => {
    const { tx, deps, booking, calls } = withAudit();
    await expirePendingBooking(tx as never, booking, deps as never, new Date(), evidence);
    expect(tx.payment.updateMany).toHaveBeenLastCalledWith({
      where: {
        bookingId: 'bk-1',
        status: PaymentStatus.PROCESSING,
        provider: 'razorpay',
        providerOrderId: 'order_ABC',
      },
      data: expect.objectContaining({
        status: PaymentStatus.FAILED,
        failureCode: 'CHECKOUT_ABANDONED',
      }),
    });
    expect(calls).toEqual([
      'claim',
      'release',
      'addOnRelease',
      `payment:${PaymentStatus.REQUIRES_PAYMENT}`,
      `payment:${PaymentStatus.PROCESSING}`,
      'audit',
    ]);
    const audit = (tx as unknown as { auditLog: { create: jest.Mock } }).auditLog.create.mock
      .calls[0][0];
    expect(audit.data).toMatchObject({
      action: 'PAYMENT_CHECKOUT_ABANDONED',
      entityType: 'Booking',
      entityId: 'bk-1',
      metadata: { providerOrderId: 'order_ABC', providerVerdict: 'NO_PAYMENT' },
    });
  });

  it('writes no audit entry when the payment had already moved on (nothing closed)', async () => {
    const { tx, deps, booking } = withAudit(0);
    await expirePendingBooking(tx as never, booking, deps as never, new Date(), evidence);
    expect(
      (tx as unknown as { auditLog: { create: jest.Mock } }).auditLog.create,
    ).not.toHaveBeenCalled();
  });

  it('a lost claim closes nothing, evidence or not', async () => {
    const s = setup(0);
    await expect(
      expirePendingBooking(s.tx as never, s.booking, s.deps as never, new Date(), evidence),
    ).resolves.toBe(false);
    expect(s.tx.payment.updateMany).not.toHaveBeenCalled();
  });

  it('a buyer cancellation never closes a PROCESSING payment', async () => {
    const { tx, deps, booking } = withAudit();
    await cancelPendingBooking(tx as never, booking, deps as never);
    const where = tx.payment.updateMany.mock.calls.map(
      (c: unknown[]) => (c[0] as never as { where: { status: string } }).where.status,
    );
    expect(where).toEqual([PaymentStatus.REQUIRES_PAYMENT]);
  });
});

/*
  2026-12: a buyer who cancels while the checkout they opened is still open. The cancel asks the
  provider first; only its word that nobody paid closes the payment, and then as
  CHECKOUT_CANCELLED, never as abandoned, and never over a capture already recorded.
*/
describe('closing a cancelled checkout', () => {
  const evidence = {
    provider: 'stripe',
    providerOrderId: 'cs_test_1',
    checkedAt: new Date('2026-12-04T01:00:00Z'),
  };
  function withAudit(closed = 1) {
    const s = setup();
    const seen: unknown[] = [];
    s.tx.payment.updateMany = jest.fn(async (args: { where: { status: unknown } }) => {
      seen.push(args.where);
      const opened = typeof args.where.status === 'object';
      s.calls.push(opened ? 'payment:open' : `payment:${String(args.where.status)}`);
      return { count: opened ? closed : 1 };
    }) as never;
    const auditCreate = jest.fn(async () => {
      s.calls.push('audit');
      return {};
    });
    (s.tx as Record<string, unknown>).auditLog = { create: auditCreate };
    return { ...s, seen, auditCreate };
  }

  it('with the evidence, closes that order as FAILED / CHECKOUT_CANCELLED and audits it', async () => {
    const { tx, deps, booking, calls, auditCreate } = withAudit();
    await expect(cancelPendingBooking(tx as never, booking, deps as never, evidence)).resolves.toBe(
      true,
    );
    expect(tx.payment.updateMany).toHaveBeenLastCalledWith({
      where: {
        bookingId: 'bk-1',
        provider: 'stripe',
        providerOrderId: 'cs_test_1',
        status: { in: [PaymentStatus.PROCESSING, 'AUTHORIZED'] },
        OR: [{ failureCode: null }, { failureCode: { not: 'CAPTURED_ON_UNPAYABLE_BOOKING' } }],
      },
      data: expect.objectContaining({
        status: PaymentStatus.FAILED,
        failureCode: 'CHECKOUT_CANCELLED',
        failureMessage: expect.stringMatching(/^The buyer cancelled the booking and stripe/),
      }),
    });
    expect(calls).toEqual([
      'claim',
      'release',
      'addOnRelease',
      `payment:${PaymentStatus.REQUIRES_PAYMENT}`,
      'payment:open',
      'audit',
    ]);
    expect((auditCreate.mock.calls[0] as unknown[])[0]).toMatchObject({
      data: {
        action: 'PAYMENT_CHECKOUT_CANCELLED',
        entityId: 'bk-1',
        metadata: { providerOrderId: 'cs_test_1', providerVerdict: 'NO_PAYMENT' },
      },
    });
  });

  it('no audit entry when the payment had already moved on', async () => {
    const { tx, deps, booking, auditCreate } = withAudit(0);
    await cancelPendingBooking(tx as never, booking, deps as never, evidence);
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('a lost claim closes nothing', async () => {
    const s = setup(0);
    await expect(
      cancelPendingBooking(s.tx as never, s.booking, s.deps as never, evidence),
    ).resolves.toBe(false);
    expect(s.tx.payment.updateMany).not.toHaveBeenCalled();
  });
});
