import {
  PendingPaymentRecoveryService,
  IN_FLIGHT_GRACE_MS,
} from './pending-payment-recovery.service';

/**
 * When the expiry guard may hand over proof that a checkout was abandoned.
 *
 * The proof closes the payment as FAILED / CHECKOUT_ABANDONED in the expiry transaction. It is
 * given ONLY when the provider listed the order with nothing settled, authorized or in
 * progress. A release for any other reason (no gateway, an attempt still open past the grace)
 * carries none, so an expired booking is never assumed to be a failed payment.
 */
describe('guardExpiryWithEvidence', () => {
  function make(provider: Record<string, unknown>) {
    const service = new PendingPaymentRecoveryService(
      { get: jest.fn(() => provider) } as never,
      { processVerifiedEvent: jest.fn().mockResolvedValue({ status: 'confirmed' }) } as never,
      { recordPaymentWebhook: jest.fn() } as never,
    );
    return service;
  }
  const booking = (provider: string, orderId: string, lapsedMsAgo = 60_000) => ({
    id: 'bk1',
    holdExpiresAt: new Date(Date.now() - lapsedMsAgo),
    payment: { provider, status: 'PROCESSING', providerOrderId: orderId },
  });

  it.each([
    ['razorpay', 'order_1', undefined],
    ['stripe', 'cs_test_1', jest.fn().mockResolvedValue('closed')],
  ])('%s: nobody paid -> release WITH evidence for that order', async (name, order, closeOrder) => {
    const service = make({ findOrderPayments: jest.fn().mockResolvedValue([]), closeOrder });
    const r = await service.guardExpiryWithEvidence(booking(name, order));
    expect(r.outcome).toBe('release');
    expect(r.abandoned).toMatchObject({ provider: name, providerOrderId: order });
    expect(r.abandoned?.checkedAt).toBeInstanceOf(Date);
  });

  it('every attempt failed -> still "nobody paid", with evidence', async () => {
    const service = make({
      findOrderPayments: jest
        .fn()
        .mockResolvedValue([
          {
            providerRef: 'pay_1',
            status: 'FAILED',
            rawStatus: 'failed',
            amountMinor: 100,
            currency: 'INR',
          },
        ]),
    });
    expect(
      (await service.guardExpiryWithEvidence(booking('razorpay', 'order_1'))).abandoned,
    ).toBeDefined();
  });

  it('an attempt still open past the grace -> released, but NO evidence: the payment stays open', async () => {
    const service = make({
      findOrderPayments: jest
        .fn()
        .mockResolvedValue([
          {
            providerRef: 'pay_1',
            status: 'PENDING',
            rawStatus: 'created',
            amountMinor: 100,
            currency: 'INR',
          },
        ]),
    });
    const r = await service.guardExpiryWithEvidence(
      booking('razorpay', 'order_1', IN_FLIGHT_GRACE_MS + 60_000),
    );
    expect(r).toEqual({ outcome: 'release' });
  });

  it('captured -> recovered through confirmation, no evidence', async () => {
    const service = make({
      findOrderPayments: jest
        .fn()
        .mockResolvedValue([
          { providerRef: 'pay_1', status: 'CAPTURED', amountMinor: 100, currency: 'INR' },
        ]),
    });
    expect(await service.guardExpiryWithEvidence(booking('razorpay', 'order_1'))).toEqual({
      outcome: 'recovered',
    });
  });

  it('provider cannot be asked -> hold back, no evidence', async () => {
    const service = make({ findOrderPayments: jest.fn().mockRejectedValue(new Error('timeout')) });
    expect(await service.guardExpiryWithEvidence(booking('razorpay', 'order_1'))).toEqual({
      outcome: 'hold_back',
    });
  });

  it('checkout could not be shut -> hold back, no evidence', async () => {
    const service = make({
      closeOrder: jest.fn().mockRejectedValue(new Error('buyer mid-payment')),
      findOrderPayments: jest.fn().mockResolvedValue([]),
    });
    expect(await service.guardExpiryWithEvidence(booking('stripe', 'cs_1'))).toEqual({
      outcome: 'hold_back',
    });
  });

  it('a cart that never reached the gateway -> release, no evidence, no provider call', async () => {
    const find = jest.fn();
    const service = make({ findOrderPayments: find });
    const r = await service.guardExpiryWithEvidence({
      id: 'b',
      payment: { provider: 'razorpay', status: 'REQUIRES_PAYMENT', providerOrderId: null },
    });
    expect(r).toEqual({ outcome: 'release' });
    expect(find).not.toHaveBeenCalled();
  });

  it('guardExpiry still answers with the bare outcome', async () => {
    const service = make({ findOrderPayments: jest.fn().mockResolvedValue([]) });
    await expect(service.guardExpiry(booking('razorpay', 'order_1'))).resolves.toBe('release');
  });
});
