import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';
import {
  PROVIDER_TIMEOUT_DEFAULTS,
  RAZORPAY_NO_ANSWER,
  ceilingTimeout,
  providerErrorOutcome,
  providerTimeouts,
  withDeadline,
} from './provider-timeouts';

function cfg(values: Record<string, unknown>) {
  return { get: <T>(k: string) => values[k] as T | undefined };
}

describe('providerTimeouts (configuration)', () => {
  it('defaults to bounded values when nothing is set: no new required variables', () => {
    expect(providerTimeouts(cfg({}))).toEqual({
      orderMs: 10_000,
      readMs: 10_000,
      moneyMs: 30_000,
      stripeMaxNetworkRetries: 1,
    });
  });

  it('reads whole numbers from strings, as Railway variables arrive', () => {
    expect(
      providerTimeouts(
        cfg({
          PAYMENT_PROVIDER_ORDER_TIMEOUT_MS: '250',
          PAYMENT_PROVIDER_READ_TIMEOUT_MS: '4000',
          PAYMENT_PROVIDER_MONEY_TIMEOUT_MS: '45000',
          STRIPE_MAX_NETWORK_RETRIES: '0',
        }),
      ),
    ).toEqual({ orderMs: 250, readMs: 4000, moneyMs: 45_000, stripeMaxNetworkRetries: 0 });
  });

  it.each([['0'], ['-5'], ['abc'], ['1.5'], ['999999999'], ['']])(
    'ignores an unusable value (%p) instead of removing the bound',
    (raw) => {
      const t = providerTimeouts(
        cfg({ PAYMENT_PROVIDER_ORDER_TIMEOUT_MS: raw, STRIPE_MAX_NETWORK_RETRIES: raw }),
      );
      expect(t.orderMs).toBe(PROVIDER_TIMEOUT_DEFAULTS.orderMs);
      if (raw !== '0') expect(t.stripeMaxNetworkRetries).toBe(1);
    },
  );
});

describe('withDeadline (the hard ceiling)', () => {
  afterEach(() => jest.useRealTimers());

  it('returns a result that arrives within the bound', async () => {
    const slow = new Promise<string>((r) => setTimeout(() => r('ok'), 20));
    await expect(withDeadline(slow, 1_000, () => new Error('late'))).resolves.toBe('ok');
  });

  it('passes a failure within the bound through untouched', async () => {
    const boom = new Error('refused');
    await expect(withDeadline(Promise.reject(boom), 1_000, () => new Error('late'))).rejects.toBe(
      boom,
    );
  });

  it('fires even when the work NEVER settles', async () => {
    jest.useFakeTimers();
    const never = new Promise<string>(() => undefined);
    const raced = withDeadline(never, 5_000, () =>
      ceilingTimeout('razorpay', 'createOrder', 5_000),
    );
    const assertion = expect(raced).rejects.toMatchObject({
      code: PaymentErrorCode.PROVIDER_TIMEOUT,
      provider: 'razorpay',
    });
    await jest.advanceTimersByTimeAsync(5_001);
    await assertion;
  });

  it('a late rejection after the ceiling fired is not an unhandled rejection', async () => {
    jest.useFakeTimers();
    let rejectLate: (e: Error) => void = () => undefined;
    const late = new Promise<string>((_, rej) => {
      rejectLate = rej;
    });
    const raced = withDeadline(late, 100, () => new Error('ceiling'));
    const assertion = expect(raced).rejects.toThrow('ceiling');
    await jest.advanceTimersByTimeAsync(101);
    await assertion;
    rejectLate(new Error('late'));
    await Promise.resolve();
  });
});

describe('providerErrorOutcome (the log field)', () => {
  it.each<[string, unknown, string]>([
    ['our ceiling', ceilingTimeout('stripe', 'refund', 10), 'timeout'],
    [
      'a Razorpay timeout tagged by the interceptor',
      { statusCode: undefined, error: { code: RAZORPAY_NO_ANSWER.timeout } },
      'timeout',
    ],
    [
      'a Razorpay connection failure tagged by the interceptor',
      { statusCode: undefined, error: { code: RAZORPAY_NO_ANSWER.connection } },
      'connection',
    ],
    [
      'a Stripe timeout',
      { type: 'StripeConnectionError', message: 'Request aborted due to timeout being reached' },
      'timeout',
    ],
    [
      'a Stripe connection error',
      { type: 'StripeConnectionError', message: 'ECONNRESET' },
      'connection',
    ],
    ['an HTTP answer', { statusCode: 502, error: { code: 'SERVER_ERROR' } }, 'http_502'],
    [
      'a wrapped HTTP answer',
      new PaymentProviderError(PaymentErrorCode.PROVIDER_UNAVAILABLE, 'x', 'razorpay', {
        statusCode: 503,
      }),
      'http_503',
    ],
    ['a raw socket error', Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), 'connection'],
    ['anything else', new RangeError('x'), 'error'],
  ])('%s -> %s', (_label, err, outcome) => {
    expect(providerErrorOutcome(err)).toBe(outcome);
  });
});
