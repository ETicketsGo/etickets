import { Logger } from '@nestjs/common';
import type { MarketplaceSplit } from '@eticketsgo/shared-types';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';
import type { ProviderOrderRecord } from '../provider/payment-provider.interface';
import {
  ORDER_UNCERTAIN_KEY,
  RazorpayOrderService,
  type RazorpayBookingContext,
} from './razorpay-order.service';

/**
 * An order creation whose answer was lost is never followed by a blind second order.
 *
 * The payment row is held in memory and changes as the service writes it, so a retry sees what
 * the failed attempt left behind - exactly as a buyer's second "Pay" would.
 */

const split: MarketplaceSplit = {
  totalMinor: 150000,
  subtotalMinor: 140000,
  taxMinor: 0,
  platformFeeMinor: 10000,
  organizerNetMinor: 140000,
};
const booking: RazorpayBookingContext = {
  id: 'bk_1',
  currency: 'INR',
  totalMinor: 150000,
  buyerName: 'Asha',
  buyerEmail: 'asha@example.test',
  userId: null,
};

const timeout = () =>
  new PaymentProviderError(PaymentErrorCode.PROVIDER_TIMEOUT, 'no answer in time', 'razorpay');
const unreachable = () =>
  new PaymentProviderError(PaymentErrorCode.PROVIDER_UNAVAILABLE, 'unreachable', 'razorpay');

function order(id: string, overrides: Partial<ProviderOrderRecord> = {}): ProviderOrderRecord {
  return {
    orderId: id,
    amountMinor: 150000,
    currency: 'INR',
    status: 'created',
    receipt: 'bk_1',
    createdAt: new Date(),
    ...overrides,
  };
}

/** A fake Redis with SET NX PX and compare-and-delete, shared by "replicas". */
function fakeRedis() {
  const keys = new Map<string, string>();
  return {
    keys,
    client: {
      set: jest.fn(async (k: string, v: string, _px: string, _ttl: number, nx: string) => {
        if (nx === 'NX' && keys.has(k)) return null;
        keys.set(k, v);
        return 'OK';
      }),
      eval: jest.fn(async (_script: string, _n: number, k: string, token: string) => {
        if (keys.get(k) === token) {
          keys.delete(k);
          return 1;
        }
        return 0;
      }),
    },
  };
}

function world(initial: Record<string, unknown> = { status: 'REQUIRES_PAYMENT', metadata: null }) {
  const row: Record<string, unknown> = { bookingId: 'bk_1', ...initial };
  const prisma = {
    payment: {
      findUnique: jest.fn(async () => ({ ...row })),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(row, data);
        return { ...row };
      }),
    },
    user: { findUnique: jest.fn().mockResolvedValue(null) },
  };
  const createPayment = jest.fn();
  const findOrdersByReceipt = jest.fn();
  const provider = { name: 'razorpay', createPayment, findOrdersByReceipt };
  const config = {
    get: (k: string) =>
      ({
        RAZORPAY_CALLBACK_URL: 'http://cb',
        APP_ENV: 'TEST',
        PAYMENT_PROVIDER_ORDER_TIMEOUT_MS: '200',
        PAYMENT_PROVIDER_READ_TIMEOUT_MS: '200',
      })[k],
    getOrThrow: () => 'rzp_test_key',
  };
  const build = (redis?: unknown) => {
    const service = new RazorpayOrderService(
      prisma as never,
      { get: () => provider } as never,
      config as never,
      { record: jest.fn() } as never,
      { upiEnabled: jest.fn().mockResolvedValue(false) } as never,
      redis as never,
    );
    // Poll quickly in tests.
    (service as unknown as { sleep: (ms: number) => Promise<void> }).sleep = () =>
      new Promise((r) => setTimeout(r, 5));
    return service;
  };
  return { row, prisma, createPayment, findOrdersByReceipt, service: build(), build };
}

/** Put the lost-answer note far enough in the past that an empty lookup is believed. */
function settled(row: Record<string, unknown>): void {
  row.metadata = { [ORDER_UNCERTAIN_KEY]: new Date(Date.now() - 5 * 60_000).toISOString() };
}

let errorSpy: jest.SpyInstance;
let logSpy: jest.SpyInstance;
beforeEach(() => {
  errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  errorSpy.mockRestore();
  logSpy.mockRestore();
});

describe('Razorpay order creation: unknown outcomes', () => {
  it('a timeout notes the unknown outcome, and the retry REUSES the order it created (no duplicate)', async () => {
    const w = world();
    w.createPayment.mockRejectedValueOnce(timeout());
    await expect(w.service.createOrder(booking, split, {})).rejects.toMatchObject({
      code: PaymentErrorCode.PROVIDER_TIMEOUT,
    });
    expect(w.row.metadata).toEqual({ [ORDER_UNCERTAIN_KEY]: expect.any(String) });
    expect(w.row.providerOrderId).toBeUndefined();

    // Razorpay did create it; the buyer presses Pay again.
    w.findOrdersByReceipt.mockResolvedValueOnce([order('order_LOST')]);
    const out = await w.service.createOrder(booking, split, { eventId: 'e1' });

    expect(out.razorpay.orderId).toBe('order_LOST');
    expect(w.createPayment).toHaveBeenCalledTimes(1); // the timed-out call only
    expect(w.findOrdersByReceipt).toHaveBeenCalledWith('bk_1');
    expect(w.row).toMatchObject({
      status: 'PROCESSING',
      providerOrderId: 'order_LOST',
      metadata: { eventId: 'e1' }, // the note is cleared
    });
  });

  it('a connection failure is an unknown outcome too', async () => {
    const w = world();
    w.createPayment.mockRejectedValueOnce(unreachable());
    await expect(w.service.createOrder(booking, split, {})).rejects.toBeInstanceOf(
      PaymentProviderError,
    );
    expect(w.row.metadata).toEqual({ [ORDER_UNCERTAIN_KEY]: expect.any(String) });
  });

  it('a refusal Razorpay made before acting is NOT noted: the next attempt creates directly', async () => {
    const w = world();
    w.createPayment.mockRejectedValueOnce(
      new PaymentProviderError(PaymentErrorCode.INVALID_REQUEST, 'refused', 'razorpay'),
    );
    await expect(w.service.createOrder(booking, split, {})).rejects.toBeInstanceOf(
      PaymentProviderError,
    );
    expect(w.prisma.payment.update).not.toHaveBeenCalled();
    w.createPayment.mockResolvedValueOnce({ providerRef: 'order_OK' });
    await w.service.createOrder(booking, split, {});
    expect(w.findOrdersByReceipt).not.toHaveBeenCalled();
  });

  it('right after a lost answer, an empty lookup proves nothing: no new order, a 503 to retry', async () => {
    const w = world();
    w.createPayment.mockRejectedValueOnce(timeout());
    await w.service.createOrder(booking, split, {}).catch(() => undefined);
    w.findOrdersByReceipt.mockResolvedValueOnce([]);
    await expect(w.service.createOrder(booking, split, {})).rejects.toMatchObject({
      code: PaymentErrorCode.PROVIDER_TIMEOUT,
    });
    expect(w.createPayment).toHaveBeenCalledTimes(1);
  });

  it('20 s after a lost answer an empty lookup still proves nothing (Razorpay search lag)', async () => {
    // QA 2026-12-04: Razorpay listed a new order under its receipt only after 18.5 s.
    const w = world();
    w.row.metadata = { [ORDER_UNCERTAIN_KEY]: new Date(Date.now() - 20_000).toISOString() };
    w.findOrdersByReceipt.mockResolvedValueOnce([]);
    await expect(w.service.createOrder(booking, split, {})).rejects.toMatchObject({
      code: PaymentErrorCode.PROVIDER_TIMEOUT,
    });
    expect(w.createPayment).not.toHaveBeenCalled();
  });

  it('when Razorpay cannot be asked, nothing is created', async () => {
    const w = world();
    settled(w.row);
    w.findOrdersByReceipt.mockRejectedValueOnce(timeout());
    await expect(w.service.createOrder(booking, split, {})).rejects.toMatchObject({
      code: PaymentErrorCode.PROVIDER_TIMEOUT,
    });
    expect(w.createPayment).not.toHaveBeenCalled();
  });

  it('an order for a different amount is not reused', async () => {
    const w = world();
    settled(w.row);
    w.findOrdersByReceipt.mockResolvedValueOnce([order('order_OLD_PRICE', { amountMinor: 1 })]);
    w.createPayment.mockResolvedValueOnce({ providerRef: 'order_NEW' });
    const out = await w.service.createOrder(booking, split, {});
    expect(out.razorpay.orderId).toBe('order_NEW');
  });

  it('recovers after an outage: failures, then a settled empty lookup, then one new order', async () => {
    const w = world();
    w.createPayment.mockRejectedValueOnce(unreachable());
    await w.service.createOrder(booking, split, {}).catch(() => undefined);
    // Razorpay is still down when the buyer retries: the lookup cannot answer, nothing is made.
    settled(w.row);
    w.findOrdersByReceipt.mockRejectedValueOnce(unreachable());
    await w.service.createOrder(booking, split, {}).catch(() => undefined);
    expect(w.createPayment).toHaveBeenCalledTimes(1);

    // Razorpay is back and holds no order for the booking: exactly one new order.
    w.findOrdersByReceipt.mockResolvedValueOnce([]);
    w.createPayment.mockResolvedValueOnce({ providerRef: 'order_AFTER' });
    const out = await w.service.createOrder(booking, split, { eventId: 'e1' });
    expect(out.razorpay.orderId).toBe('order_AFTER');
    expect(w.row).toMatchObject({ providerOrderId: 'order_AFTER', metadata: { eventId: 'e1' } });

    // And any later "Pay" reuses it without asking Razorpay anything.
    const again = await w.service.createOrder(booking, split, {});
    expect(again.razorpay.orderId).toBe('order_AFTER');
    expect(w.createPayment).toHaveBeenCalledTimes(2);
  });
});

describe('Razorpay order creation: concurrent "Pay" for one booking', () => {
  it('two concurrent requests on one replica make ONE order and both get it', async () => {
    const w = world();
    w.createPayment.mockImplementation(
      () => new Promise((r) => setTimeout(() => r({ providerRef: 'order_ONE' }), 40)),
    );
    const [a, b] = await Promise.all([
      w.service.createOrder(booking, split, {}),
      w.service.createOrder(booking, split, {}),
    ]);
    expect(w.createPayment).toHaveBeenCalledTimes(1);
    expect(a.razorpay.orderId).toBe('order_ONE');
    expect(b.razorpay.orderId).toBe('order_ONE');
  });

  it('two replicas sharing Redis make ONE order', async () => {
    const w = world();
    const redis = fakeRedis();
    const replicaA = w.build(redis);
    const replicaB = w.build(redis);
    w.createPayment.mockImplementation(
      () => new Promise((r) => setTimeout(() => r({ providerRef: 'order_ONE' }), 40)),
    );
    const results = await Promise.all([
      replicaA.createOrder(booking, split, {}),
      replicaB.createOrder(booking, split, {}),
      replicaA.createOrder(booking, split, {}),
    ]);
    expect(w.createPayment).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.razorpay.orderId)).toEqual(['order_ONE', 'order_ONE', 'order_ONE']);
    expect(redis.keys.size).toBe(0); // released
    expect([...redis.client.set.mock.calls[0]].slice(0, 1)[0]).toBe('etg:test:payorder:bk_1');
  });

  it('a request that waits on a FAILED first attempt does not create blindly', async () => {
    const w = world();
    w.createPayment.mockImplementationOnce(
      () => new Promise((_, rej) => setTimeout(() => rej(timeout()), 40)),
    );
    w.findOrdersByReceipt.mockResolvedValue([]);
    const results = await Promise.allSettled([
      w.service.createOrder(booking, split, {}),
      w.service.createOrder(booking, split, {}),
    ]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    // The second took the claim after the first failed, looked for the order, and made none.
    expect(w.createPayment).toHaveBeenCalledTimes(1);
  });

  it('when Redis is down, the claim falls back to this process', async () => {
    const w = world();
    const broken = {
      client: {
        set: jest.fn().mockRejectedValue(new Error('redis down')),
        eval: jest.fn(),
      },
    };
    const service = w.build(broken);
    w.createPayment.mockImplementation(
      () => new Promise((r) => setTimeout(() => r({ providerRef: 'order_ONE' }), 40)),
    );
    await Promise.all([
      service.createOrder(booking, split, {}),
      service.createOrder(booking, split, {}),
    ]);
    expect(w.createPayment).toHaveBeenCalledTimes(1);
  });
});
