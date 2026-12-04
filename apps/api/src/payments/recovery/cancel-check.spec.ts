import {
  CANCEL_PROVIDER_TIMEOUT_MS,
  PendingPaymentRecoveryService,
} from './pending-payment-recovery.service';

/**
 * What a buyer's cancel learns from the provider before it decides the payment's outcome.
 *
 * A cancel is not a payment failure. Only the provider's word that nobody paid closes the
 * payment; a capture refuses the cancel and is confirmed; anything uncertain (an attempt still
 * running, an error, a timeout) cancels the booking and leaves the payment open.
 */
describe('PendingPaymentRecoveryService.checkBeforeCancel', () => {
  function make(provider: Record<string, unknown>) {
    const payments = { processVerifiedEvent: jest.fn().mockResolvedValue({ status: 'confirmed' }) };
    const service = new PendingPaymentRecoveryService(
      { get: jest.fn(() => provider) } as never,
      payments as never,
      { recordPaymentWebhook: jest.fn() } as never,
    );
    return { service, payments };
  }
  const booking = (provider: string, orderId: string | null, status = 'PROCESSING') => ({
    id: 'bk1',
    payment: { provider, status, providerOrderId: orderId },
  });

  afterEach(() => jest.useRealTimers());

  it('no gateway checkout (REQUIRES_PAYMENT, or no order): cancel, no provider call', async () => {
    const find = jest.fn();
    const { service } = make({ findOrderPayments: find });
    await expect(
      service.checkBeforeCancel(booking('razorpay', null, 'REQUIRES_PAYMENT')),
    ).resolves.toEqual({ outcome: 'cancel' });
    await expect(service.checkBeforeCancel(booking('razorpay', null))).resolves.toEqual({
      outcome: 'cancel',
    });
    expect(find).not.toHaveBeenCalled();
  });

  it('Razorpay: no payment on the order -> cancel with evidence for that order', async () => {
    const { service } = make({ findOrderPayments: jest.fn().mockResolvedValue([]) });
    const r = await service.checkBeforeCancel(booking('razorpay', 'order_1'));
    expect(r).toMatchObject({
      outcome: 'cancel',
      noPayment: { provider: 'razorpay', providerOrderId: 'order_1' },
    });
  });

  it('Stripe: the session is expired first, then read as expired -> cancel with evidence', async () => {
    const closeOrder = jest.fn().mockResolvedValue('closed');
    const findOrderPayments = jest.fn().mockResolvedValue([]);
    const { service } = make({ closeOrder, findOrderPayments });
    const r = await service.checkBeforeCancel(booking('stripe', 'cs_test_1', 'AUTHORIZED'));
    expect(closeOrder).toHaveBeenCalledWith('cs_test_1');
    expect(closeOrder.mock.invocationCallOrder[0]).toBeLessThan(
      findOrderPayments.mock.invocationCallOrder[0],
    );
    expect(r).toMatchObject({ outcome: 'cancel', noPayment: { providerOrderId: 'cs_test_1' } });
  });

  it('Razorpay: a UPI request still awaiting the buyer -> cancel, payment left open', async () => {
    const { service } = make({
      findOrderPayments: jest.fn().mockResolvedValue([
        {
          providerRef: 'pay_1',
          status: 'PENDING',
          rawStatus: 'created',
          amountMinor: 1,
          currency: 'INR',
        },
      ]),
    });
    const r = await service.checkBeforeCancel(booking('razorpay', 'order_1'));
    expect(r).toEqual({
      outcome: 'cancel',
      awaiting: { verdict: 'in_progress', reason: expect.any(String) },
    });
  });

  it('Stripe: the session cannot be expired (buyer mid-payment) -> cancel, payment left open', async () => {
    const { service } = make({
      closeOrder: jest.fn().mockRejectedValue(new Error('session is completing')),
      findOrderPayments: jest.fn().mockResolvedValue([]),
    });
    const r = await service.checkBeforeCancel(booking('stripe', 'cs_1'));
    expect(r).toMatchObject({ outcome: 'cancel', awaiting: { verdict: 'unverifiable' } });
    expect(r).not.toHaveProperty('noPayment');
  });

  it('provider error -> cancel, payment left open', async () => {
    const { service } = make({ findOrderPayments: jest.fn().mockRejectedValue(new Error('503')) });
    const r = await service.checkBeforeCancel(booking('razorpay', 'order_1'));
    expect(r).toMatchObject({
      outcome: 'cancel',
      awaiting: { verdict: 'unverifiable', reason: '503' },
    });
  });

  it('a provider that never answers is cut off at the timeout -> unverifiable', async () => {
    jest.useFakeTimers();
    const { service } = make({ findOrderPayments: () => new Promise(() => undefined) });
    const pending = service.checkBeforeCancel(booking('razorpay', 'order_1'));
    await jest.advanceTimersByTimeAsync(CANCEL_PROVIDER_TIMEOUT_MS + 1);
    await expect(pending).resolves.toMatchObject({
      outcome: 'cancel',
      awaiting: { verdict: 'unverifiable', reason: expect.stringMatching(/did not answer/) },
    });
  });

  it.each([
    [
      'razorpay',
      'order_1',
      { providerRef: 'pay_1', status: 'CAPTURED', amountMinor: 500, currency: 'INR' },
    ],
    [
      'stripe',
      'cs_1',
      { providerRef: 'pi_1', status: 'SUCCEEDED', amountMinor: 500, currency: 'USD' },
    ],
  ])(
    '%s: already captured -> paid, and confirmed through the canonical path',
    async (name, order, p) => {
      const { service, payments } = make({
        closeOrder: name === 'stripe' ? jest.fn().mockResolvedValue('not_open') : undefined,
        findOrderPayments: jest.fn().mockResolvedValue([p]),
      });
      const r = await service.checkBeforeCancel(booking(name, order));
      expect(r).toEqual({ outcome: 'paid', providerRef: p.providerRef });
      expect(payments.processVerifiedEvent).toHaveBeenCalledWith({
        type: 'payment.succeeded',
        bookingId: 'bk1',
        providerRef: p.providerRef,
        amountMinor: 500,
        currency: p.currency,
        checkoutSessionId: order,
      });
    },
  );

  it('captured but the confirmation fails -> still refused (the money is real)', async () => {
    const { service, payments } = make({
      findOrderPayments: jest
        .fn()
        .mockResolvedValue([
          { providerRef: 'pay_1', status: 'CAPTURED', amountMinor: 5, currency: 'INR' },
        ]),
    });
    payments.processVerifiedEvent.mockRejectedValue(new Error('amount mismatch'));
    await expect(service.checkBeforeCancel(booking('razorpay', 'order_1'))).resolves.toEqual({
      outcome: 'paid',
      providerRef: 'pay_1',
    });
  });
});
