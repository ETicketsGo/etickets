import {
  IN_FLIGHT_GRACE_MS,
  PendingPaymentRecoveryService,
} from './pending-payment-recovery.service';
import { verdictFromOrderPayments } from './captured-payment-verdict';

/**
 * A UPI request sitting unanswered in the buyer's app when the hold lapses is listed by Razorpay
 * as `created`, which the sweep used to read as "nobody paid". An attempt that can still succeed
 * now keeps the seats, for a bounded time. (Hardening added with the 2026-11-25 fix; that
 * payment itself was a new attempt started after release, which Checkout's timeout prevents.)
 */
describe('a payment attempt still in flight keeps the seats, for a while', () => {
  const attempt = (rawStatus: string, status = 'REQUIRES_PAYMENT') => ({
    providerRef: 'pay_1',
    status: status as never,
    amountMinor: 71298,
    currency: 'INR',
    rawStatus,
  });

  describe('the verdict', () => {
    it('a UPI request the buyer has not answered is in progress, not "nobody paid"', () => {
      expect(verdictFromOrderPayments([attempt('created')])).toMatchObject({ kind: 'in_progress' });
    });
    it('an authorized payment awaiting capture is in progress', () => {
      expect(verdictFromOrderPayments([attempt('authorized', 'AUTHORIZED')])).toMatchObject({
        kind: 'in_progress',
      });
    });
    it('a failed attempt alone is still nobody paid', () => {
      expect(verdictFromOrderPayments([attempt('failed', 'FAILED')])).toEqual({ kind: 'none' });
    });
    it('a capture outranks an attempt in flight', () => {
      expect(
        verdictFromOrderPayments([attempt('created'), attempt('captured', 'CAPTURED')]),
      ).toMatchObject({ kind: 'captured' });
    });
    it('an attempt still awaiting payment is not "nobody paid", even with no raw status', () => {
      /*
        This used to read as "nobody paid". Since 2026-12 only attempts that ENDED without
        money (failed, cancelled) add up to that: an attempt still waiting for payment, however
        the adapter words it, is not evidence of an abandoned cart.
      */
      const { rawStatus: _ignored, ...bare } = attempt('created');
      expect(verdictFromOrderPayments([bare as never])).toMatchObject({ kind: 'in_progress' });
    });
  });

  describe('the guard', () => {
    function make(payments: unknown[]) {
      const resolver = {
        get: jest.fn(() => ({ findOrderPayments: jest.fn().mockResolvedValue(payments) })),
      };
      const metrics = { recordPaymentWebhook: jest.fn() };
      const service = new PendingPaymentRecoveryService(
        resolver as never,
        { processVerifiedEvent: jest.fn() } as never,
        metrics as never,
      );
      return { service, metrics };
    }
    const booking = (lapsedMsAgo: number) => ({
      id: 'bk1',
      holdExpiresAt: new Date(Date.now() - lapsedMsAgo),
      payment: { provider: 'razorpay', status: 'PROCESSING', providerOrderId: 'order_1' },
    });

    it('holds back inside the grace while the buyer can still approve', async () => {
      const { service, metrics } = make([attempt('created')]);
      // 3.5 minutes past the hold, an attempt still waiting on the buyer.
      await expect(service.guardExpiry(booking(3.5 * 60_000))).resolves.toBe('hold_back');
      expect(metrics.recordPaymentWebhook).toHaveBeenCalledWith(
        'razorpay',
        'expiry_attempt_in_flight',
      );
    });

    it('releases once the grace is over, so one stuck attempt cannot hold stock for ever', async () => {
      const { service, metrics } = make([attempt('created')]);
      await expect(service.guardExpiry(booking(IN_FLIGHT_GRACE_MS + 1_000))).resolves.toBe(
        'release',
      );
      expect(metrics.recordPaymentWebhook).toHaveBeenCalledWith(
        'razorpay',
        'expiry_in_flight_grace_over',
      );
    });

    it('still releases at once when nobody even started paying', async () => {
      const { service } = make([]);
      await expect(service.guardExpiry(booking(1_000))).resolves.toBe('release');
    });
  });
});
