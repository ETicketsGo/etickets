import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StripePaymentProvider, stripeCheckoutError } from './stripe-payment.provider';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';

/**
 * Stripe calls are bounded at construction (timeout + SDK retries per kind of call), and a hard
 * ceiling catches an SDK that never settles. The SDK is mocked: no call reaches Stripe.
 */

const constructed: Array<{ timeout?: number; maxNetworkRetries?: number }> = [];
const mockSessionsCreate = jest.fn();
const mockRefundsCreate = jest.fn();
const mockTransfersCreate = jest.fn();
const mockSessionsRetrieve = jest.fn();

jest.mock('stripe', () =>
  jest
    .fn()
    .mockImplementation((_key: string, opts: { timeout?: number; maxNetworkRetries?: number }) => {
      constructed.push(opts);
      return {
        checkout: { sessions: { create: mockSessionsCreate, retrieve: mockSessionsRetrieve } },
        refunds: { create: mockRefundsCreate },
        transfers: { create: mockTransfersCreate },
        webhooks: { constructEvent: jest.fn() },
      };
    }),
);

function makeProvider(values: Record<string, string> = {}): StripePaymentProvider {
  const all: Record<string, string> = {
    STRIPE_SECRET_KEY: 'sk_test_123',
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
    STRIPE_SUCCESS_URL: 'http://localhost:3000/ok?session_id={CHECKOUT_SESSION_ID}',
    STRIPE_CANCEL_URL: 'http://localhost:3000/cancel',
    ...values,
  };
  const config = { get: (k: string) => all[k], getOrThrow: (k: string) => all[k] };
  return new StripePaymentProvider(config as unknown as ConfigService);
}

const input = {
  bookingId: 'bk_1',
  amountMinor: 5_000,
  currency: 'usd',
  buyerEmail: 'buyer@example.com',
  idempotencyKey: 'bk_1',
  expiresAt: new Date('2026-12-04T10:30:00Z'),
};

let errorSpy: jest.SpyInstance;
beforeEach(() => {
  constructed.length = 0;
  for (const m of [
    mockSessionsCreate,
    mockRefundsCreate,
    mockTransfersCreate,
    mockSessionsRetrieve,
  ])
    m.mockReset();
  errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => errorSpy.mockRestore());

describe('Stripe client bounds', () => {
  it('replaces the SDK default (80 s, 2 retries) with bounded clients; order creation gets no SDK retries', () => {
    makeProvider();
    // read, order, money - in construction order.
    expect(constructed.map((o) => [o.timeout, o.maxNetworkRetries])).toEqual([
      [10_000, 1],
      [10_000, 0],
      [30_000, 1],
    ]);
  });

  it('takes the bounds from configuration', () => {
    makeProvider({
      PAYMENT_PROVIDER_ORDER_TIMEOUT_MS: '250',
      PAYMENT_PROVIDER_READ_TIMEOUT_MS: '3000',
      PAYMENT_PROVIDER_MONEY_TIMEOUT_MS: '40000',
      STRIPE_MAX_NETWORK_RETRIES: '2',
    });
    expect(constructed.map((o) => [o.timeout, o.maxNetworkRetries])).toEqual([
      [3_000, 2],
      [250, 0],
      [40_000, 2],
    ]);
  });
});

describe('Stripe Checkout creation under a slow or absent provider', () => {
  it('a delayed answer within the bound succeeds, under the stable idempotency key', async () => {
    mockSessionsCreate.mockImplementation(
      () => new Promise((r) => setTimeout(() => r({ id: 'cs_1', url: 'https://pay/cs_1' }), 30)),
    );
    const intent = await makeProvider().createPayment(input);
    expect(intent.providerOrderId).toBe('cs_1');
    expect(mockSessionsCreate.mock.calls[0][1]).toEqual({ idempotencyKey: 'bk_1:1796380200' });
  });

  it('a retry of the same attempt sends the SAME idempotency key (Stripe replays the Session)', async () => {
    mockSessionsCreate
      .mockRejectedValueOnce({
        type: 'StripeConnectionError',
        message: 'Request aborted due to timeout being reached (10000ms)',
      })
      .mockResolvedValueOnce({ id: 'cs_1', url: 'https://pay/cs_1' });
    const provider = makeProvider();
    await expect(provider.createPayment(input)).rejects.toMatchObject({
      code: PaymentErrorCode.PROVIDER_TIMEOUT,
    });
    await provider.createPayment(input);
    const keys = mockSessionsCreate.mock.calls.map((c) => c[1].idempotencyKey);
    expect(keys).toEqual(['bk_1:1796380200', 'bk_1:1796380200']);
  });

  it('the hard ceiling fires even if the SDK never settles', async () => {
    mockSessionsCreate.mockImplementation(() => new Promise(() => undefined));
    const startedAt = Date.now();
    const err = await makeProvider({ PAYMENT_PROVIDER_ORDER_TIMEOUT_MS: '20' })
      .createPayment(input)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PaymentProviderError);
    expect(err).toMatchObject({ code: PaymentErrorCode.PROVIDER_TIMEOUT, provider: 'stripe' });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });
});

describe('stripeCheckoutError', () => {
  it.each<[string, unknown, string]>([
    [
      'timeout',
      { type: 'StripeConnectionError', message: 'Request aborted due to timeout being reached' },
      PaymentErrorCode.PROVIDER_TIMEOUT,
    ],
    [
      'connection',
      { type: 'StripeConnectionError', message: 'ECONNRESET' },
      PaymentErrorCode.PROVIDER_UNAVAILABLE,
    ],
    [
      'Stripe 5xx',
      { type: 'StripeAPIError', statusCode: 500 },
      PaymentErrorCode.PROVIDER_UNAVAILABLE,
    ],
    [
      'rate limited',
      { type: 'StripeRateLimitError', statusCode: 429 },
      PaymentErrorCode.PROVIDER_UNAVAILABLE,
    ],
    [
      'our earlier call with this key still running',
      { type: 'StripeIdempotencyError', code: 'idempotency_key_in_use', statusCode: 409 },
      PaymentErrorCode.PROVIDER_UNAVAILABLE,
    ],
  ])('%s is a retryable normalized error', (_label, raw, code) => {
    const err = stripeCheckoutError(raw);
    expect(err).toBeInstanceOf(PaymentProviderError);
    expect(err).toMatchObject({ code });
    expect((err as PaymentProviderError).retryable).toBe(true);
  });

  it('a refusal Stripe made before acting is a definite INVALID_REQUEST (nothing created)', () => {
    const refusal = { type: 'StripeInvalidRequestError', statusCode: 400 };
    expect(stripeCheckoutError(refusal)).toMatchObject({ code: PaymentErrorCode.INVALID_REQUEST });
    const denied = { type: 'StripeAuthenticationError', statusCode: 401 };
    expect(stripeCheckoutError(denied)).toMatchObject({
      code: PaymentErrorCode.AUTHENTICATION_FAILED,
    });
  });

  it('a key reused with different parameters is NOT "nothing created": a request under it ran', () => {
    const mismatch = { type: 'StripeIdempotencyError', code: 'idempotency_error', statusCode: 400 };
    expect(stripeCheckoutError(mismatch)).toMatchObject({ code: PaymentErrorCode.DUPLICATE });
  });
});

describe('Stripe money moves under a slow provider', () => {
  it('a refund that never settles hits the ceiling, is thrown once, and is logged sanitized', async () => {
    mockRefundsCreate.mockImplementation(() => new Promise(() => undefined));
    const provider = makeProvider({
      PAYMENT_PROVIDER_MONEY_TIMEOUT_MS: '20',
      STRIPE_MAX_NETWORK_RETRIES: '0',
    });
    await expect(
      provider.refund({ providerRef: 'pi_1', amountMinor: 100, idempotencyKey: 'etg-rf-1' }),
    ).rejects.toMatchObject({ code: PaymentErrorCode.PROVIDER_TIMEOUT });
    expect(mockRefundsCreate).toHaveBeenCalledTimes(1);
    const lines = errorSpy.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(lines).toEqual([
      expect.objectContaining({ provider: 'stripe', operation: 'refund', outcome: 'timeout' }),
    ]);
    expect(JSON.stringify(lines)).not.toContain('sk_test_123');
  });

  it('a transfer that never settles is INDETERMINATE, never REFUSED', async () => {
    mockTransfersCreate.mockImplementation(() => new Promise(() => undefined));
    const outcome = await makeProvider({
      PAYMENT_PROVIDER_MONEY_TIMEOUT_MS: '20',
      STRIPE_MAX_NETWORK_RETRIES: '0',
    }).createTransfer({
      destinationAccountId: 'acct_1',
      amountMinor: 100,
      currency: 'usd',
      idempotencyKey: 'etg-tr-1',
    });
    expect(outcome.kind).toBe('INDETERMINATE');
    expect(mockTransfersCreate).toHaveBeenCalledTimes(1);
  });
});
