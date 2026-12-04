import { ConfigService } from '@nestjs/config';
import { RazorpayPaymentProvider, razorpayOrderError } from './razorpay-payment.provider';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';

/**
 * Order creation fails as a normalized payment error, never as a bare 500.
 *
 * Uses the REAL Razorpay SDK (no jest.mock of 'razorpay'): the defect is in what the SDK itself
 * throws. Only its HTTP client's `post` is replaced, so no network call is made. When the
 * request gets no HTTP answer (connection reset, DNS failure, dropped keep-alive socket) the
 * SDK's `normalizeError` reads `err.response.status` from an axios error with no response and
 * throws a TypeError - which the exception filter could only answer with 500.
 */

function makeProvider(): RazorpayPaymentProvider {
  const values: Record<string, string> = {
    RAZORPAY_KEY_ID: 'rzp_test_key',
    RAZORPAY_KEY_SECRET: 'rzp_test_secret',
    RAZORPAY_WEBHOOK_SECRET: 'whsec',
  };
  const config = {
    get: (k: string) => values[k],
    getOrThrow: (k: string) => values[k],
  } as unknown as ConfigService;
  return new RazorpayPaymentProvider(config);
}

/** The SDK's axios instance, whose `post` the SDK wraps with its own `normalizeError`. */
function sdkHttp(provider: RazorpayPaymentProvider): { post: jest.Mock | unknown } {
  return (provider as unknown as { client: { api: { rq: { post: unknown } } } }).client.api.rq;
}

const input = {
  bookingId: 'bk_1',
  amountMinor: 50_000,
  currency: 'INR',
  buyerEmail: 'buyer@example.com',
  idempotencyKey: 'bk_1',
  metadata: { eventId: 'ev_1', organizerId: 'org_1' },
};

/** What axios rejects with when the socket closes before any response. */
function noResponseError(): Error {
  return Object.assign(new Error('socket hang up'), {
    isAxiosError: true,
    code: 'ECONNRESET',
    response: undefined,
  });
}

describe('Razorpay order creation errors', () => {
  it('the SDK itself turns a no-response failure into a TypeError (the 500 shape)', async () => {
    const provider = makeProvider();
    sdkHttp(provider).post = jest.fn().mockRejectedValue(noResponseError());
    const sdk = (
      provider as unknown as { client: { orders: { create: (b: object) => Promise<unknown> } } }
    ).client;
    const thrown = await sdk.orders.create({ amount: 1, currency: 'INR' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown).not.toBeInstanceOf(PaymentProviderError);
  });

  it('a network failure becomes PROVIDER_UNAVAILABLE (503), not an unknown error (500)', async () => {
    const provider = makeProvider();
    sdkHttp(provider).post = jest.fn().mockRejectedValue(noResponseError());
    const thrown = await provider.createPayment(input).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(PaymentProviderError);
    expect((thrown as PaymentProviderError).code).toBe(PaymentErrorCode.PROVIDER_UNAVAILABLE);
    expect((thrown as PaymentProviderError).provider).toBe('razorpay');
    // The original is kept for the log, not lost.
    expect((thrown as PaymentProviderError).causeError).toBeInstanceOf(TypeError);
  });

  it('an HTTP refusal is classified by status, with Razorpay code but not its description', async () => {
    const provider = makeProvider();
    sdkHttp(provider).post = jest.fn().mockRejectedValue(
      Object.assign(new Error('Request failed with status code 400'), {
        isAxiosError: true,
        response: {
          status: 400,
          data: {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'contact buyer@example.com is invalid',
            },
          },
        },
      }),
    );
    const thrown = (await provider
      .createPayment(input)
      .catch((e: unknown) => e)) as PaymentProviderError;
    expect(thrown).toBeInstanceOf(PaymentProviderError);
    expect(thrown.code).toBe(PaymentErrorCode.INVALID_REQUEST);
    expect(thrown.message).toContain('BAD_REQUEST_ERROR');
    expect(thrown.message).not.toContain('buyer@example.com');
  });

  it.each([
    [401, PaymentErrorCode.AUTHENTICATION_FAILED],
    [403, PaymentErrorCode.AUTHENTICATION_FAILED],
    [429, PaymentErrorCode.PROVIDER_UNAVAILABLE],
    [500, PaymentErrorCode.PROVIDER_UNAVAILABLE],
    [502, PaymentErrorCode.PROVIDER_UNAVAILABLE],
    [422, PaymentErrorCode.INVALID_REQUEST],
  ])('HTTP %s maps to %s', (statusCode, code) => {
    expect(razorpayOrderError({ statusCode, error: { code: 'X' } }).code).toBe(code);
  });

  it('passes an already-normalized error through untouched', () => {
    const e = new PaymentProviderError(PaymentErrorCode.DUPLICATE, 'dup', 'razorpay');
    expect(razorpayOrderError(e)).toBe(e);
  });

  it('undefined and odd values are still a normalized, retryable error', () => {
    expect(razorpayOrderError(undefined).code).toBe(PaymentErrorCode.PROVIDER_UNAVAILABLE);
    expect(razorpayOrderError('boom').retryable).toBe(true);
  });
});
