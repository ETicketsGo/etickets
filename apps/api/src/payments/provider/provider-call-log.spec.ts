import { requestContext } from '../../common/request-context';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';
import { logProviderFailure, providerFailureLine } from './provider-call-log';
import { razorpayOrderError } from './razorpay-payment.provider';

/**
 * A failed provider call is one JSON line: provider, operation, duration, the normalized code
 * and the provider's own code, joined to the request by its correlation id. No bodies, no buyer.
 */
describe('provider call failure line', () => {
  it('carries the correlation id of the request it ran in', () => {
    const err = razorpayOrderError(
      new TypeError("Cannot read properties of undefined (reading 'status')"),
    );
    const line = requestContext.run(
      { correlationId: 'corr-9', method: 'POST', path: '/api/x' },
      () =>
        providerFailureLine(
          {
            provider: 'razorpay',
            operation: 'createOrder',
            startedAt: 1_000,
            error: err,
            bookingId: 'bk_1',
          },
          1_250,
        ),
    );
    expect(line).not.toContain('\n');
    expect(JSON.parse(line)).toEqual({
      event: 'payment_provider_call_failed',
      correlationId: 'corr-9',
      provider: 'razorpay',
      operation: 'createOrder',
      bookingId: 'bk_1',
      durationMs: 250,
      outcome: 'connection',
      errorCode: PaymentErrorCode.PROVIDER_UNAVAILABLE,
      errorName: 'TypeError',
    });
  });

  it('keeps the provider code of an HTTP refusal but never its description or buyer data', () => {
    const err = razorpayOrderError({
      statusCode: 400,
      error: { code: 'BAD_REQUEST_ERROR', description: 'buyer@example.com +919876543210' },
    });
    const line = providerFailureLine(
      { provider: 'razorpay', operation: 'createOrder', startedAt: 0, error: err },
      5,
    );
    const rec = JSON.parse(line);
    expect(rec).toMatchObject({
      correlationId: null,
      errorCode: PaymentErrorCode.INVALID_REQUEST,
      providerCode: 'BAD_REQUEST_ERROR HTTP_400',
      errorName: 'object',
    });
    expect(line).not.toContain('buyer@example.com');
    expect(line).not.toContain('9876543210');
  });

  it('marks an error an adapter let through raw as UNNORMALIZED', () => {
    const rec = JSON.parse(
      providerFailureLine(
        {
          provider: 'stripe',
          operation: 'createPayment',
          startedAt: 0,
          error: new RangeError('x'),
        },
        1,
      ),
    );
    expect(rec).toMatchObject({ errorCode: 'UNNORMALIZED', errorName: 'RangeError' });
  });

  it('logs through the given logger and never throws', () => {
    const logger = { error: jest.fn() };
    logProviderFailure(logger, {
      provider: 'razorpay',
      operation: 'createOrder',
      startedAt: Date.now(),
      error: new PaymentProviderError(PaymentErrorCode.PROVIDER_TIMEOUT, 't', 'razorpay'),
    });
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.parse(logger.error.mock.calls[0][0]).errorCode).toBe('PROVIDER_TIMEOUT');
    const broken = {
      error: jest.fn(() => {
        throw new Error('sink down');
      }),
    };
    expect(() =>
      logProviderFailure(broken, { provider: 'p', operation: 'o', startedAt: 0, error: undefined }),
    ).not.toThrow();
  });
});
