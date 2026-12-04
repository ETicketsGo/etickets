import { BookingStatus, PaymentStatus } from '@eticketsgo/shared-types';
import { BookingsService } from './bookings.service';

/**
 * A buyer cancelling their own unpaid booking, on the default (non-orchestrated) path.
 *
 * `POST /bookings/:id/cancel` answered "not available" unless booking orchestration was active,
 * which it is not by default — so a buyer who changed their mind at the payment screen could
 * only close the tab, and the seats stayed held against nobody until the timer ran out.
 *
 * The release itself is the claim-first helper the expiry sweep uses (see its own spec). These
 * are about who may cancel, what may be cancelled, and that a lost claim releases nothing.
 */
const OWNER = { id: 'u-1', email: 'b@t.test', fullName: 'B', roles: [] } as never;
const STRANGER = { id: 'u-2', email: 's@t.test', fullName: 'S', roles: [] } as never;
const ADMIN = { id: 'admin-1', email: 'a@t.test', fullName: 'A', roles: ['ADMIN'] } as never;

function setup(
  over: {
    status?: string;
    userId?: string | null;
    claimCount?: number;
    paymentStatus?: string;
  } = {},
) {
  const booking = {
    id: 'bk-1',
    organizationId: 'org-1',
    userId: over.userId === undefined ? 'u-1' : over.userId,
    status: over.status ?? BookingStatus.PENDING_PAYMENT,
    eventSessionId: 'sess-1',
    holdExpiresAt: new Date(Date.now() + 5 * 60_000),
    seatBased: true,
    items: [{ ticketTypeId: 'tt-1', addOnId: null, quantity: 2 }],
    payment: { status: over.paymentStatus ?? PaymentStatus.REQUIRES_PAYMENT },
  };
  const tx = {
    booking: { updateMany: jest.fn().mockResolvedValue({ count: over.claimCount ?? 1 }) },
    payment: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const strategy = { release: jest.fn().mockResolvedValue(undefined) };
  const inventory = { forSeating: jest.fn().mockReturnValue(strategy) };
  const addOnInventory = { release: jest.fn().mockResolvedValue(undefined) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const prisma = {
    booking: {
      findUnique: jest
        .fn()
        .mockResolvedValueOnce(booking)
        // What a re-read finds after a lost claim: somebody else got there first.
        .mockResolvedValue({ status: BookingStatus.CONFIRMED }),
    },
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const stub = {} as never;
  const service = new BookingsService(
    prisma as never,
    stub, // pricing
    stub, // pricingStrategies
    audit as never,
    inventory as never,
    addOnInventory as never,
    stub, // metrics
    stub, // lockShadow
    stub, // bookingShadow
  );
  return { service, prisma, tx, strategy, inventory, audit };
}

describe('BookingsService.cancelUnpaid', () => {
  it('cancels the owner’s unpaid booking and releases its hold', async () => {
    const { service, tx, strategy, inventory, audit } = setup();
    await expect(service.cancelUnpaid(OWNER, 'bk-1')).resolves.toEqual({
      id: 'bk-1',
      status: BookingStatus.CANCELLED,
      refundPending: false,
    });

    expect(tx.booking.updateMany).toHaveBeenCalledWith({
      where: { id: 'bk-1', status: BookingStatus.PENDING_PAYMENT },
      data: expect.objectContaining({ status: BookingStatus.CANCELLED }),
    });
    expect(inventory.forSeating).toHaveBeenCalledWith(true);
    expect(strategy.release).toHaveBeenCalledTimes(1);
    expect(tx.booking.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      strategy.release.mock.invocationCallOrder[0],
    );
    expect(tx.payment.updateMany).toHaveBeenCalledWith({
      where: { bookingId: 'bk-1', status: PaymentStatus.REQUIRES_PAYMENT },
      data: { status: PaymentStatus.FAILED },
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'BOOKING_CANCELLED',
        entityId: 'bk-1',
        actorUserId: 'u-1',
      }),
    );
  });

  it('refuses platform staff: a back-office role is not the buyer', async () => {
    const { service, strategy, prisma } = setup();
    await expect(service.cancelUnpaid(ADMIN, 'bk-1')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(strategy.release).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a stranger before anything is touched', async () => {
    const { service, prisma } = setup();
    await expect(service.cancelUnpaid(STRANGER, 'bk-1')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a signed-in user on a guest booking, which is nobody’s to cancel here', async () => {
    const { service, prisma } = setup({ userId: null });
    await expect(service.cancelUnpaid(OWNER, 'bk-1')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a confirmed booking and points at refunds instead', async () => {
    const { service, prisma } = setup({ status: BookingStatus.CONFIRMED });
    await expect(service.cancelUnpaid(OWNER, 'bk-1')).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringMatching(/refund/i),
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a booking that has already expired', async () => {
    const { service, prisma } = setup({ status: BookingStatus.EXPIRED });
    await expect(service.cancelUnpaid(OWNER, 'bk-1')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('releases nothing when a confirmation or sweep claimed the booking first', async () => {
    const { service, strategy, tx, audit } = setup({ claimCount: 0 });
    await expect(service.cancelUnpaid(OWNER, 'bk-1')).rejects.toMatchObject({
      code: 'CONFLICT',
      // Answered with what the booking actually became, re-read after the lost claim.
      message: expect.stringMatching(/refund/i),
    });
    expect(strategy.release).not.toHaveBeenCalled();
    expect(tx.payment.updateMany).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('still cancels while a payment is PROCESSING, leaving that payment for its webhook', async () => {
    // A late capture lands on a booking that can no longer be paid and is filed as a finance
    // discrepancy by the confirm path, rather than issuing tickets for released seats.
    const { service, tx, strategy } = setup({ paymentStatus: PaymentStatus.PROCESSING });
    await service.cancelUnpaid(OWNER, 'bk-1');
    expect(strategy.release).toHaveBeenCalledTimes(1);
    expect(tx.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { bookingId: 'bk-1', status: PaymentStatus.REQUIRES_PAYMENT },
      }),
    );
  });
});

/**
 * A guest cancelling their own unpaid booking.
 *
 * Reported from QA: "I click on cancel booking and select yes cancel nothing is happening, still on
 * review and pay". The route answered 409 for every guest, on the reasoning that nothing tied a
 * guest booking to the browser that made it. `guestSessionHash` is that tie, and it is written in
 * every orchestration mode - so the reason had expired, and the buyer was left watching a countdown
 * while the seats stayed held against nobody.
 *
 * Who may cancel is the router's question, because the credential arrives in a header: it demands
 * `BOUND` from the same verifier the guest payment route uses, and its own spec covers that. These
 * are about the service half - that a guest's release is the account holder's release, and that the
 * guest door does not open onto an account holder's booking.
 */
describe('BookingsService.cancelUnpaidAsGuest', () => {
  it('releases the hold exactly as an account holder’s cancel does', async () => {
    const { service, tx, strategy, inventory } = setup({ userId: null });
    await expect(service.cancelUnpaidAsGuest('bk-1')).resolves.toEqual({
      id: 'bk-1',
      status: BookingStatus.CANCELLED,
      refundPending: false,
    });

    // Claim first, release second - the same order, because it is the same code path.
    expect(tx.booking.updateMany).toHaveBeenCalledWith({
      where: { id: 'bk-1', status: BookingStatus.PENDING_PAYMENT },
      data: expect.objectContaining({ status: BookingStatus.CANCELLED }),
    });
    expect(inventory.forSeating).toHaveBeenCalledWith(true);
    expect(strategy.release).toHaveBeenCalledTimes(1);
    expect(tx.booking.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      strategy.release.mock.invocationCallOrder[0],
    );
    expect(tx.payment.updateMany).toHaveBeenCalledWith({
      where: { bookingId: 'bk-1', status: PaymentStatus.REQUIRES_PAYMENT },
      data: { status: PaymentStatus.FAILED },
    });
  });

  it('records the cancel with no actor, because a guest is not a user', async () => {
    const { service, audit } = setup({ userId: null });
    await service.cancelUnpaidAsGuest('bk-1');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'BOOKING_CANCELLED',
        entityId: 'bk-1',
        actorUserId: null,
        metadata: expect.objectContaining({ cancelledBy: 'GUEST' }),
      }),
    );
  });

  it('refuses an account holder’s booking, whatever token was presented', async () => {
    // The token is checked before this is reached; the point here is that a booking with an owner
    // is not a guest booking, so this door is shut on it regardless.
    const { service, prisma } = setup({ userId: 'u-1' });
    await expect(service.cancelUnpaidAsGuest('bk-1')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a booking that is already paid for and points at refunds', async () => {
    const { service, prisma } = setup({ userId: null, status: BookingStatus.CONFIRMED });
    await expect(service.cancelUnpaidAsGuest('bk-1')).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringMatching(/refund/i),
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('releases nothing when a sweep or confirmation claimed the booking first', async () => {
    const { service, strategy, audit } = setup({ userId: null, claimCount: 0 });
    await expect(service.cancelUnpaidAsGuest('bk-1')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(strategy.release).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
});

/**
 * Cancelling while the checkout the buyer opened is still open (2026-12).
 *
 * A cancel is not a payment failure: the provider is asked first. These pin what the booking
 * service does with each answer; what the question itself returns is `cancel-check.spec.ts`.
 */
describe('cancel with a checkout open at the gateway', () => {
  function withRecovery(check: unknown, paymentStatus: string = PaymentStatus.PROCESSING) {
    const s = setup({ paymentStatus });
    const booking = {
      id: 'bk-1',
      organizationId: 'org-1',
      userId: 'u-1',
      status: BookingStatus.PENDING_PAYMENT,
      eventSessionId: 'sess-1',
      holdExpiresAt: new Date(Date.now() + 5 * 60_000),
      seatBased: true,
      items: [{ ticketTypeId: 'tt-1', addOnId: null, quantity: 2 }],
      payment: { status: paymentStatus, provider: 'razorpay', providerOrderId: 'order_1' },
    };
    s.prisma.booking.findUnique = jest
      .fn()
      .mockResolvedValueOnce(booking)
      .mockResolvedValue({ status: BookingStatus.CONFIRMED });
    const recovery = {
      needsCancelCheck: jest.fn(
        (p: { status: string; providerOrderId: string | null }) =>
          (p.status === 'PROCESSING' || p.status === 'AUTHORIZED') && !!p.providerOrderId,
      ),
      checkBeforeCancel: jest.fn().mockResolvedValue(check),
    };
    const stub = {} as never;
    const service = new BookingsService(
      s.prisma as never,
      stub,
      stub,
      s.audit as never,
      s.inventory as never,
      { release: jest.fn() } as never,
      stub,
      stub,
      stub,
      undefined, // config
      undefined, // payments
      undefined, // policyService
      recovery as never,
    );
    (s.tx as Record<string, unknown>).auditLog = { create: jest.fn().mockResolvedValue({}) };
    return { ...s, service, recovery };
  }

  it('cancel before any payment attempt: no provider question at all', async () => {
    const m = withRecovery({ outcome: 'cancel' }, PaymentStatus.REQUIRES_PAYMENT);
    await expect(m.service.cancelUnpaid(OWNER, 'bk-1')).resolves.toMatchObject({
      status: BookingStatus.CANCELLED,
    });
    expect(m.recovery.checkBeforeCancel).not.toHaveBeenCalled();
    expect(m.tx.payment.updateMany).toHaveBeenCalledTimes(1);
  });

  it('provider shows no payment: cancelled, and the payment closed as CHECKOUT_CANCELLED', async () => {
    const noPayment = { provider: 'razorpay', providerOrderId: 'order_1', checkedAt: new Date() };
    const m = withRecovery({ outcome: 'cancel', noPayment });
    await m.service.cancelUnpaid(OWNER, 'bk-1');
    expect(m.recovery.checkBeforeCancel).toHaveBeenCalledWith({
      id: 'bk-1',
      payment: { provider: 'razorpay', status: 'PROCESSING', providerOrderId: 'order_1' },
    });
    expect(m.tx.payment.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'FAILED', failureCode: 'CHECKOUT_CANCELLED' }),
      }),
    );
    expect(m.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'BOOKING_CANCELLED',
        metadata: expect.objectContaining({ paymentOutcome: 'CHECKOUT_CANCELLED' }),
      }),
    );
  });

  it.each(['in_progress', 'unverifiable'] as const)(
    'cancel during an attempt (%s): cancelled, payment left open and marked awaiting reconciliation',
    async (verdict) => {
      const m = withRecovery({ outcome: 'cancel', awaiting: { verdict, reason: 'busy' } });
      await expect(m.service.cancelUnpaid(OWNER, 'bk-1')).resolves.toMatchObject({
        status: BookingStatus.CANCELLED,
      });
      expect(m.strategy.release).toHaveBeenCalledTimes(1);
      // Only the never-opened payment state is touched; nothing is marked failed.
      expect(m.tx.payment.updateMany).toHaveBeenCalledTimes(1);
      expect(m.tx.payment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { bookingId: 'bk-1', status: 'REQUIRES_PAYMENT' } }),
      );
      expect(m.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'PAYMENT_CHECKOUT_AWAITING_RECONCILIATION',
          entityId: 'bk-1',
          metadata: expect.objectContaining({ source: 'cancel', verdict }),
        }),
      );
    },
  );

  it('provider already captured: refused with BOOKING_PAYMENT_RECEIVED, nothing released', async () => {
    const m = withRecovery({ outcome: 'paid', providerRef: 'pay_1' });
    await expect(m.service.cancelUnpaid(OWNER, 'bk-1')).rejects.toMatchObject({
      code: 'BOOKING_PAYMENT_RECEIVED',
      message: expect.stringMatching(/payment has gone through/),
    });
    expect(m.prisma.$transaction).not.toHaveBeenCalled();
    expect(m.strategy.release).not.toHaveBeenCalled();
  });

  it('a guest cancel asks the provider the same way', async () => {
    const m = withRecovery({ outcome: 'paid', providerRef: 'pay_1' });
    m.prisma.booking.findUnique = jest.fn().mockResolvedValue({
      id: 'bk-1',
      organizationId: 'org-1',
      userId: null,
      status: BookingStatus.PENDING_PAYMENT,
      items: [],
      payment: { status: 'AUTHORIZED', provider: 'stripe', providerOrderId: 'cs_1' },
    });
    await expect(m.service.cancelUnpaidAsGuest('bk-1')).rejects.toMatchObject({
      code: 'BOOKING_PAYMENT_RECEIVED',
    });
  });

  it('a counter sale never asks a provider', async () => {
    const m = withRecovery({ outcome: 'paid', providerRef: 'x' });
    await m.service.releaseCounterSale('bk-1', 'staff-1');
    expect(m.recovery.checkBeforeCancel).not.toHaveBeenCalled();
  });

  it('a webhook confirming between the question and the claim: refused, nothing closed', async () => {
    const noPayment = { provider: 'razorpay', providerOrderId: 'order_1', checkedAt: new Date() };
    const m = withRecovery({ outcome: 'cancel', noPayment });
    m.tx.booking.updateMany.mockResolvedValue({ count: 0 });
    await expect(m.service.cancelUnpaid(OWNER, 'bk-1')).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(m.tx.payment.updateMany).not.toHaveBeenCalled();
  });
});
