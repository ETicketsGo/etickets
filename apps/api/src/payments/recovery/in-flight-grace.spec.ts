import {
  IN_FLIGHT_GRACE_MS,
  PendingPaymentRecoveryService,
} from './pending-payment-recovery.service';
import { verdictFromOrderPayments } from './captured-payment-verdict';

/**
 * The 2026-11-25 sweep: the buyer's UPI request was sitting unanswered in their app when the hold
 * lapsed, Razorpay listed it as `created`, and the seats were released 3.5 minutes before the
 * buyer approved it. An attempt that can still succeed now keeps the seats, for a bounded time.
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
    it('an adapter that reports no raw status keeps the old answer', () => {
      const { rawStatus: _ignored, ...bare } = attempt('created');
      expect(verdictFromOrderPayments([bare as never])).toEqual({ kind: 'none' });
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

    it('holds back inside the grace, which is what would have saved the 2026-11-25 booking', async () => {
      const { service, metrics } = make([attempt('created')]);
      // The buyer approved 3.5 minutes after the hold lapsed.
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
