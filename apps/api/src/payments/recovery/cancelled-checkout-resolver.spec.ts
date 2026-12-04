import {
  CANCELLED_CHECKOUT_MAX_ATTEMPTS,
  cancelledCheckoutRetryDelayMs,
  cancelledCheckoutRetryState,
} from './cancelled-checkout-resolver';
import { CancelledCheckoutResolverService } from './cancelled-checkout-resolver.service';

/**
 * Following up a checkout the buyer cancelled while it was open, with bounded retries.
 */
describe('cancelled checkout retry rules', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it('delays grow 1, 2, 4 ... minutes and stop at six hours', () => {
    expect(cancelledCheckoutRetryDelayMs(1)).toBe(60_000);
    expect(cancelledCheckoutRetryDelayMs(2)).toBe(120_000);
    expect(cancelledCheckoutRetryDelayMs(3)).toBe(240_000);
    expect(cancelledCheckoutRetryDelayMs(20)).toBe(6 * 3600_000);
  });

  it('never asked -> due; asked too recently -> wait; past the delay -> due', () => {
    expect(cancelledCheckoutRetryState(0, null, now)).toBe('due');
    expect(cancelledCheckoutRetryState(2, ago(60_000), now)).toBe('wait');
    expect(cancelledCheckoutRetryState(2, ago(120_000), now)).toBe('due');
  });

  it('retries are bounded', () => {
    expect(cancelledCheckoutRetryState(CANCELLED_CHECKOUT_MAX_ATTEMPTS, ago(1e9), now)).toBe(
      'exhausted',
    );
  });
});

describe('CancelledCheckoutResolverService.run', () => {
  const now = new Date('2026-12-05T12:00:00Z');

  function make(opts: {
    verdict: unknown;
    attempts?: Date[];
    lateCaptureForBooking?: boolean;
    lateCaptureForPayment?: boolean;
    confirmFails?: boolean;
    closedCount?: number;
    provider?: string;
  }) {
    const provider = opts.provider ?? 'razorpay';
    const row = {
      id: 'p1',
      bookingId: 'bk1',
      provider,
      providerOrderId: provider === 'stripe' ? 'cs_1' : 'order_1',
      booking: { organizationId: 'org1' },
    };
    const tx = {
      payment: { updateMany: jest.fn().mockResolvedValue({ count: opts.closedCount ?? 1 }) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      payment: { findMany: jest.fn().mockResolvedValue([row]) },
      lateCapture: {
        findFirst: jest.fn().mockResolvedValue(opts.lateCaptureForBooking ? { id: 'lc' } : null),
        findUnique: jest.fn().mockResolvedValue(opts.lateCaptureForPayment ? { id: 'lc' } : null),
      },
      auditLog: {
        findMany: jest
          .fn()
          .mockResolvedValue((opts.attempts ?? []).map((createdAt) => ({ createdAt }))),
        create: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    };
    const recovery = { askProvider: jest.fn().mockResolvedValue(opts.verdict) };
    const payments = {
      processVerifiedEvent: opts.confirmFails
        ? jest.fn().mockRejectedValue(new Error('boom'))
        : jest.fn().mockResolvedValue({ status: 'captured_on_unpayable_booking' }),
    };
    const service = new CancelledCheckoutResolverService(
      prisma as never,
      recovery as never,
      payments as never,
    );
    return { service, prisma, tx, recovery, payments, row };
  }

  it('selects only open payments with an order, on bookings cancelled in the last 7 days', async () => {
    const m = make({ verdict: { kind: 'none' } });
    await m.service.run(now);
    const where = m.prisma.payment.findMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ['PROCESSING', 'AUTHORIZED'] });
    expect(where.providerOrderId).toEqual({ not: null });
    expect(where.booking.status).toBe('CANCELLED');
    expect(where.booking.cancelledAt.gte.getTime()).toBe(now.getTime() - 7 * 24 * 3600_000);
  });

  it.each(['razorpay', 'stripe'])(
    '%s: no payment -> closed FAILED / CHECKOUT_CANCELLED by the guarded update',
    async (provider) => {
      const m = make({ verdict: { kind: 'none' }, provider });
      const r = await m.service.run(now);
      expect(r).toMatchObject({ asked: 1, closed: 1 });
      expect(m.recovery.askProvider).toHaveBeenCalledWith(provider, m.row.providerOrderId);
      expect(m.tx.payment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            bookingId: 'bk1',
            provider,
            providerOrderId: m.row.providerOrderId,
          }),
          data: expect.objectContaining({ status: 'FAILED', failureCode: 'CHECKOUT_CANCELLED' }),
        }),
      );
      expect(m.tx.auditLog.create.mock.calls[0][0].data.action).toBe('PAYMENT_CHECKOUT_CANCELLED');
    },
  );

  it('a close that matched nothing (moved on meanwhile) counts nothing and audits nothing', async () => {
    const m = make({ verdict: { kind: 'none' }, closedCount: 0 });
    const r = await m.service.run(now);
    expect(r.closed).toBe(0);
    expect(m.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it('captured -> handed to the confirmation path (late capture), nothing refunded here', async () => {
    const m = make({
      verdict: { kind: 'captured', providerRef: 'pay_9', amountMinor: 500, currency: 'INR' },
    });
    const r = await m.service.run(now);
    expect(r.handedToLateCapture).toBe(1);
    expect(m.payments.processVerifiedEvent).toHaveBeenCalledWith({
      type: 'payment.succeeded',
      bookingId: 'bk1',
      providerRef: 'pay_9',
      amountMinor: 500,
      currency: 'INR',
      checkoutSessionId: 'order_1',
    });
    expect(m.tx.payment.updateMany).not.toHaveBeenCalled();
  });

  it('captured but already recorded as a late capture -> not handed over again', async () => {
    const m = make({
      verdict: { kind: 'captured', providerRef: 'pay_9', amountMinor: 500, currency: 'INR' },
      lateCaptureForPayment: true,
    });
    const r = await m.service.run(now);
    expect(r.handedToLateCapture).toBe(0);
    expect(m.payments.processVerifiedEvent).not.toHaveBeenCalled();
  });

  it('a booking the late-capture workflow already owns is not even asked about', async () => {
    const m = make({ verdict: { kind: 'none' }, lateCaptureForBooking: true });
    const r = await m.service.run(now);
    expect(r.asked).toBe(0);
    expect(m.recovery.askProvider).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'in_progress', providerRef: 'pay_1', reason: 'awaiting the buyer' }],
    [{ kind: 'unverifiable', reason: 'timeout' }],
  ])('no definite answer (%j) -> no status change, one retry recorded', async (verdict) => {
    const m = make({ verdict, attempts: [new Date(now.getTime() - 5 * 60_000)] });
    const r = await m.service.run(now);
    expect(r).toMatchObject({ asked: 1, stillPending: 1, closed: 0 });
    expect(m.prisma.$transaction).not.toHaveBeenCalled();
    expect(m.prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'PAYMENT_CHECKOUT_AWAITING_RECONCILIATION',
        entityId: 'bk1',
        metadata: expect.objectContaining({ source: 'resolver', attempt: 2 }),
      }),
    });
  });

  it('a failed hand-over is a retry, never a status change', async () => {
    const m = make({
      verdict: { kind: 'captured', providerRef: 'pay_9', amountMinor: 500, currency: 'INR' },
      confirmFails: true,
    });
    const r = await m.service.run(now);
    expect(r).toMatchObject({ handedToLateCapture: 0, stillPending: 1 });
    expect(m.prisma.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it('asked a moment ago -> waits; retries used up -> left for the daily report', async () => {
    const waiting = make({ verdict: { kind: 'none' }, attempts: [new Date(now.getTime() - 1000)] });
    expect(await waiting.service.run(now)).toMatchObject({ asked: 0 });
    expect(waiting.recovery.askProvider).not.toHaveBeenCalled();

    const done = make({
      verdict: { kind: 'none' },
      attempts: Array.from({ length: CANCELLED_CHECKOUT_MAX_ATTEMPTS }, () => new Date(0)),
    });
    expect(await done.service.run(now)).toMatchObject({ asked: 0, exhausted: 1 });
    expect(done.recovery.askProvider).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    const m = make({ verdict: { kind: 'none' } });
    m.prisma.payment.findMany.mockRejectedValue(new Error('db down'));
    await expect(m.service.run(now)).resolves.toMatchObject({ candidates: 0 });
  });
});
