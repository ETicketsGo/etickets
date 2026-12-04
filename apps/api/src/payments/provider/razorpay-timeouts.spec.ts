import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RazorpayPaymentProvider } from './razorpay-payment.provider';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';

/**
 * Razorpay calls give up within their bound, and a timeout is reported as one.
 *
 * The REAL Razorpay SDK and its real axios client, pointed at a local HTTP server that this
 * spec controls (never at Razorpay): the defects are in what the SDK does on a slow or silent
 * socket, so mocking the SDK would prove nothing.
 */

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let baseURL: string;
let handler: Handler;
let requests: string[];

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

let errorSpy: jest.SpyInstance;
beforeEach(() => {
  requests = [];
  handler = (_req, res) => json(res, 200, {});
  errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  errorSpy.mockRestore();
});

function json(res: ServerResponse, status: number, body: unknown, delayMs = 0): void {
  setTimeout(() => {
    if (res.writableEnded || res.destroyed) return;
    // No keep-alive reuse between cases: each one sees a fresh socket.
    res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify(body));
  }, delayMs);
}

const SDK_CLIENTS = ['client', 'readClient', 'moneyClient'] as const;
type SdkHttp = { defaults: { baseURL?: string; timeout?: number }; post: unknown };

function http(provider: RazorpayPaymentProvider, which: (typeof SDK_CLIENTS)[number]): SdkHttp {
  return (provider as unknown as Record<string, { api: { rq: SdkHttp } }>)[which].api.rq;
}

function makeProvider(values: Record<string, string | boolean> = {}, target = baseURL) {
  const all: Record<string, string | boolean> = {
    RAZORPAY_KEY_ID: 'rzp_test_key',
    RAZORPAY_KEY_SECRET: 'rzp_test_secret',
    RAZORPAY_WEBHOOK_SECRET: 'whsec',
    RAZORPAY_ROUTE_ENABLED: true,
    PAYMENT_PROVIDER_ORDER_TIMEOUT_MS: '300',
    PAYMENT_PROVIDER_READ_TIMEOUT_MS: '300',
    PAYMENT_PROVIDER_MONEY_TIMEOUT_MS: '300',
    ...values,
  };
  const config = { get: (k: string) => all[k], getOrThrow: (k: string) => all[k] };
  const provider = new RazorpayPaymentProvider(config as unknown as ConfigService);
  for (const c of SDK_CLIENTS) http(provider, c).defaults.baseURL = target;
  return provider;
}

const order = {
  bookingId: 'bk_1',
  amountMinor: 50_000,
  currency: 'INR',
  buyerEmail: 'buyer@example.com',
  idempotencyKey: 'bk_1',
};

function logLines(): Array<Record<string, unknown>> {
  return errorSpy.mock.calls.map((c) => JSON.parse(String(c[0])));
}

describe('Razorpay client bounds', () => {
  it('each client carries its own configured timeout; the defaults are bounded', () => {
    const defaults = new RazorpayPaymentProvider({
      get: (k: string) =>
        ({ RAZORPAY_KEY_ID: 'rzp_test_k', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'w' })[
          k
        ],
    } as unknown as ConfigService);
    expect(http(defaults, 'client').defaults.timeout).toBe(10_000);
    expect(http(defaults, 'readClient').defaults.timeout).toBe(10_000);
    expect(http(defaults, 'moneyClient').defaults.timeout).toBe(30_000);

    const tuned = makeProvider({
      PAYMENT_PROVIDER_ORDER_TIMEOUT_MS: '1500',
      PAYMENT_PROVIDER_READ_TIMEOUT_MS: '2500',
      PAYMENT_PROVIDER_MONEY_TIMEOUT_MS: '45000',
    });
    expect(http(tuned, 'client').defaults.timeout).toBe(1500);
    expect(http(tuned, 'readClient').defaults.timeout).toBe(2500);
    expect(http(tuned, 'moneyClient').defaults.timeout).toBe(45_000);
  });
});

describe('Razorpay order creation under a slow or absent provider', () => {
  it('a delayed answer that arrives within the bound succeeds', async () => {
    handler = (_req, res) => json(res, 200, { id: 'order_SLOW_OK' }, 100);
    const intent = await makeProvider().createPayment(order);
    expect(intent.providerRef).toBe('order_SLOW_OK');
    expect(requests).toEqual(['POST /v1/orders']);
  });

  it('an answer beyond the bound is PROVIDER_TIMEOUT (503, retryable), sent exactly once', async () => {
    handler = (_req, res) => json(res, 200, { id: 'order_TOO_LATE' }, 1_500);
    const startedAt = Date.now();
    const err = await makeProvider()
      .createPayment(order)
      .catch((e: unknown) => e);
    expect(Date.now() - startedAt).toBeLessThan(1_300);
    expect(err).toBeInstanceOf(PaymentProviderError);
    expect(err).toMatchObject({ code: PaymentErrorCode.PROVIDER_TIMEOUT, provider: 'razorpay' });
    expect((err as PaymentProviderError).retryable).toBe(true);
    // Never resent by the adapter: the order may exist, and the order service reconciles it.
    expect(requests).toEqual(['POST /v1/orders']);
  });

  it('a provider that accepts the connection and never answers is PROVIDER_TIMEOUT', async () => {
    handler = () => undefined; // hold the socket open, say nothing
    await expect(makeProvider().createPayment(order)).rejects.toMatchObject({
      code: PaymentErrorCode.PROVIDER_TIMEOUT,
    });
  });

  it('a refused connection is PROVIDER_UNAVAILABLE, not a TypeError', async () => {
    // A port nothing listens on.
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));

    const err = await makeProvider({}, `http://127.0.0.1:${port}`)
      .createPayment(order)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PaymentProviderError);
    expect(err).toMatchObject({ code: PaymentErrorCode.PROVIDER_UNAVAILABLE });
    expect(err).not.toBeInstanceOf(TypeError);
  });

  it('the hard ceiling fires even if the SDK never settles', async () => {
    const provider = makeProvider({ PAYMENT_PROVIDER_ORDER_TIMEOUT_MS: '20' });
    // Bypass axios entirely: a promise that never resolves or rejects.
    http(provider, 'client').post = jest.fn(() => new Promise(() => undefined));
    const startedAt = Date.now();
    await expect(provider.createPayment(order)).rejects.toMatchObject({
      code: PaymentErrorCode.PROVIDER_TIMEOUT,
      provider: 'razorpay',
    });
    // 20 ms bound + 1 s grace.
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it('a Razorpay 5xx stays an HTTP answer (PROVIDER_UNAVAILABLE), not a timeout', async () => {
    handler = (_req, res) =>
      json(res, 502, { error: { code: 'SERVER_ERROR', description: 'buyer@example.com' } });
    await expect(makeProvider().createPayment(order)).rejects.toMatchObject({
      code: PaymentErrorCode.PROVIDER_UNAVAILABLE,
    });
  });
});

describe('Razorpay reads and money moves under a slow provider', () => {
  it('a timed-out read is PROVIDER_TIMEOUT and logs one sanitized line', async () => {
    handler = (_req, res) => json(res, 200, { id: 'pay_1' }, 1_500);
    await expect(makeProvider().getPayment('pay_SECRETLESS')).rejects.toMatchObject({
      code: PaymentErrorCode.PROVIDER_TIMEOUT,
    });
    const lines = logLines();
    expect(lines).toEqual([
      expect.objectContaining({
        event: 'payment_provider_call_failed',
        provider: 'razorpay',
        operation: 'fetchPayment',
        outcome: 'timeout',
        errorCode: 'PROVIDER_TIMEOUT',
      }),
    ]);
    expect(typeof lines[0].durationMs).toBe('number');
    const text = JSON.stringify(lines);
    expect(text).not.toContain('rzp_test_secret');
    expect(text).not.toContain('127.0.0.1');
  });

  it('a timed-out refund is thrown (unknown outcome) and sent exactly once', async () => {
    handler = (_req, res) => json(res, 200, { id: 'rfnd_1', status: 'processed' }, 1_500);
    const err = await makeProvider()
      .refund({ providerRef: 'pay_1', amountMinor: 100, idempotencyKey: 'etg-rf-1' })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: PaymentErrorCode.PROVIDER_TIMEOUT });
    expect(requests).toEqual(['POST /v1/payments/pay_1/refund']);
  });

  it('a timed-out transfer is INDETERMINATE (settled by reading), sent exactly once', async () => {
    handler = (_req, res) => json(res, 200, { id: 'trf_1' }, 1_500);
    const outcome = await makeProvider().createTransfer({
      destinationAccountId: 'acc_1',
      amountMinor: 100,
      currency: 'inr',
      idempotencyKey: 'etg-tr-1',
    });
    expect(outcome.kind).toBe('INDETERMINATE');
    expect(requests).toEqual(['POST /v1/transfers']);
  });

  it('a receipt lookup that cannot be answered throws; it never reads as "no order"', async () => {
    handler = () => undefined;
    await expect(makeProvider().findOrdersByReceipt('bk_1')).rejects.toMatchObject({
      code: PaymentErrorCode.PROVIDER_TIMEOUT,
    });
  });

  it('a receipt lookup returns the orders under our receipt, newest first', async () => {
    handler = (_req, res) =>
      json(res, 200, {
        items: [
          {
            id: 'order_OLD',
            amount: 100,
            currency: 'INR',
            status: 'created',
            receipt: 'bk_1',
            created_at: 10,
          },
          {
            id: 'order_NEW',
            amount: 100,
            currency: 'INR',
            status: 'attempted',
            receipt: 'bk_1',
            created_at: 20,
          },
        ],
      });
    const orders = await makeProvider().findOrdersByReceipt('bk_1');
    expect(orders.map((o) => o.orderId)).toEqual(['order_NEW', 'order_OLD']);
    expect(requests[0]).toMatch(/^GET \/v1\/orders\?.*receipt=bk_1/);
  });
});
