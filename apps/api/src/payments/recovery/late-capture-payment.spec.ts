import { PaymentStatus } from '@eticketsgo/shared-types';
import { closePaymentAfterLateRefund, LATE_CAPTURE_REFUNDED } from './late-capture-payment';

/**
 * A late capture refunded in full closes the booking's payment record, and nothing else.
 *
 * FAILED, never REFUNDED: settlement counts REFUNDED payments as organizer sales and subtracts
 * refunds from Refund rows only, and a late capture has neither a sale nor a Refund row.
 */
describe('closePaymentAfterLateRefund', () => {
  const row = {
    kind: 'UNPAYABLE_BOOKING',
    provider: 'razorpay',
    providerPaymentId: 'pay_X',
    providerOrderId: 'order_X',
    bookingId: 'bk1',
    amountMinor: 51918,
    currency: 'INR',
  };
  const refund = {
    refundedMinor: 51918,
    providerRefundId: 'rfnd_X',
    processedAt: new Date('2026-10-06T06:27:00Z'),
  };
  const tx = (count = 1) => ({ payment: { updateMany: jest.fn().mockResolvedValue({ count }) } });

  it('closes the open payment of that booking and order as FAILED / LATE_CAPTURE_REFUNDED', async () => {
    const t = tx();
    await expect(closePaymentAfterLateRefund(t as never, row, refund)).resolves.toBe(true);
    const args = t.payment.updateMany.mock.calls[0][0];
    expect(args.where).toEqual({
      bookingId: 'bk1',
      provider: 'razorpay',
      status: {
        in: [PaymentStatus.REQUIRES_PAYMENT, PaymentStatus.PROCESSING, PaymentStatus.FAILED],
      },
      providerOrderId: 'order_X',
    });
    expect(args.data).toMatchObject({
      status: PaymentStatus.FAILED,
      providerStatus: 'refunded',
      failureCode: LATE_CAPTURE_REFUNDED,
    });
    expect(args.data.failureMessage).toContain('pay_X');
    expect(args.data.failureMessage).toContain('rfnd_X');
    expect(args.data).not.toHaveProperty('refundedMinor');
  });

  it('never marks the payment REFUNDED, PARTIALLY_REFUNDED or SUCCEEDED', async () => {
    const t = tx();
    await closePaymentAfterLateRefund(t as never, row, refund);
    const { where, data } = t.payment.updateMany.mock.calls[0][0];
    expect(data.status).toBe(PaymentStatus.FAILED);
    for (const applied of ['SUCCEEDED', 'REFUNDED', 'PARTIALLY_REFUNDED']) {
      expect(where.status.in).not.toContain(applied);
    }
  });

  it('leaves a DUPLICATE_CAPTURE alone: that booking was paid by another capture', async () => {
    const t = tx();
    await expect(
      closePaymentAfterLateRefund(t as never, { ...row, kind: 'DUPLICATE_CAPTURE' }, refund),
    ).resolves.toBe(false);
    expect(t.payment.updateMany).not.toHaveBeenCalled();
  });

  it('does nothing until the refund covers the whole capture', async () => {
    const t = tx();
    await expect(
      closePaymentAfterLateRefund(t as never, row, { ...refund, refundedMinor: 50000 }),
    ).resolves.toBe(false);
    expect(t.payment.updateMany).not.toHaveBeenCalled();
  });

  it('without a provider order, still scoped to the booking and provider', async () => {
    const t = tx();
    await closePaymentAfterLateRefund(t as never, { ...row, providerOrderId: null }, refund);
    expect(t.payment.updateMany.mock.calls[0][0].where).not.toHaveProperty('providerOrderId');
  });

  it('reports false when nothing matched (already closed, or moved on)', async () => {
    await expect(closePaymentAfterLateRefund(tx(0) as never, row, refund)).resolves.toBe(false);
  });
});
