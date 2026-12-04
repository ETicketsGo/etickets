import { Logger } from '@nestjs/common';
import type { MarketplaceSplit } from '@eticketsgo/shared-types';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';
import type { ProviderOrderRecord } from '../provider/payment-provider.interface';
import {
  ORDER_UNCERTAIN_KEY,
  RazorpayOrderService,
  type RazorpayBookingContext,
} from '../razorpay/razorpay-order.service';
import { OrderAttemptsService } from './order-attempts.service';
import { OrderAttemptReconciler } from './order-attempt-reconciler.service';
import { fakeOrderAttemptDb } from '../test-support/order-attempt-memory-db';

/**
 * Durable duplicate-order prevention, end to end against an in-memory database that enforces
 * the same unique keys and conditional updates Postgres does, and a fake Razorpay whose receipt
 * search lags order creation (as measured on QA: 18.5 s).
 *
 * "Restart" below means NEW service instances over the SAME stored rows: everything the
 * services know after a restart is what the database holds.
 */

type Row = Record<string, unknown>;
const fakeDb = () => fakeOrderAttemptDb();

/** A Razorpay test account: orders it holds, and a receipt search that lags creation. */
function fakeRazorpay() {
  const orders: (ProviderOrderRecord & { visible: boolean; notes: Row })[] = [];
  let n = 0;
  /** What the next createPayment does after Razorpay has (or has not) made the order. */
  let behaviour: 'answer' | 'lose-answer' | 'refuse' | 'unreachable' | 'hang' = 'answer';
  let searchDown = false;
  const make = (notes: Row) => {
    const o = {
      orderId: `order_${++n}`,
      amountMinor: 150000,
      currency: 'INR',
      status: 'created',
      receipt: 'bk_1',
      createdAt: new Date(),
      visible: false,
      notes,
    };
    orders.push(o);
    return o;
  };
  const provider = {
    name: 'razorpay',
    createPayment: jest.fn(async (input: { metadata?: Row }) => {
      const b = behaviour;
      if (b === 'refuse') {
        throw new PaymentProviderError(PaymentErrorCode.INVALID_REQUEST, 'bad', 'razorpay');
      }
      if (b === 'unreachable') {
        // Connection refused before anything reached Razorpay - but we cannot know that.
        throw new PaymentProviderError(PaymentErrorCode.PROVIDER_UNAVAILABLE, 'down', 'razorpay');
      }
      const o = make(input.metadata ?? {});
      if (b === 'lose-answer') {
        throw new PaymentProviderError(PaymentErrorCode.PROVIDER_TIMEOUT, 'no answer', 'razorpay');
      }
      if (b === 'hang') return new Promise<never>(() => undefined);
      await new Promise((r) => setTimeout(r, 20));
      return { providerRef: o.orderId, clientActionUrl: o.orderId, status: 'REQUIRES_PAYMENT' };
    }),
    findOrdersByReceipt: jest.fn(async (receipt: string) => {
      if (searchDown) {
        throw new PaymentProviderError(PaymentErrorCode.PROVIDER_UNAVAILABLE, 'down', 'razorpay');
      }
      return orders
        .filter((o) => o.visible && o.receipt === receipt)
        .map(({ visible: _v, notes: _n, ...o }) => o);
    }),
  };
  return {
    orders,
    provider,
    set: (b: typeof behaviour) => (behaviour = b),
    searchDown: (down: boolean) => (searchDown = down),
    /** The search index catches up. */
    catchUp: () => orders.forEach((o) => (o.visible = true)),
  };
}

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

/** One "process": the services as Nest would build them, over the given database. */
function boot(db: ReturnType<typeof fakeDb>, rzp: ReturnType<typeof fakeRazorpay>) {
  const attempts = new OrderAttemptsService(db as never);
  (attempts as unknown as { sleep: (ms: number) => Promise<void> }).sleep = () =>
    new Promise((r) => setTimeout(r, 2));
  const orders = new RazorpayOrderService(
    db as never,
    { get: () => rzp.provider } as never,
    config as never,
    { record: jest.fn() } as never,
    { upiEnabled: jest.fn().mockResolvedValue(false) } as never,
    attempts,
  );
  const reconciler = new OrderAttemptReconciler(db as never, attempts, orders);
  return { attempts, orders, reconciler, pay: () => orders.createOrder(booking, split, {}) };
}

const unconfirmed = expect.objectContaining({ code: 'PAYMENT_SETUP_UNCONFIRMED' });

/** Time passes: the attempt is older and its lease has run out. */
function age(db: ReturnType<typeof fakeDb>, ms: number) {
  for (const a of db.attempts) {
    a.createdAt = new Date((a.createdAt as Date).getTime() - ms);
    a.leaseUntil = new Date((a.leaseUntil as Date).getTime() - ms);
    if (a.lastCheckedAt) a.lastCheckedAt = new Date((a.lastCheckedAt as Date).getTime() - ms);
  }
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('durable duplicate-order prevention (Razorpay)', () => {
  it('records the attempt BEFORE asking Razorpay, and stores the order with it', async () => {
    const db = fakeDb();
    const rzp = fakeRazorpay();
    const { pay } = boot(db, rzp);
    let attemptsWhenCalled = -1;
    rzp.provider.createPayment.mockImplementationOnce(async () => {
      attemptsWhenCalled = db.attempts.length;
      return { providerRef: 'order_x', clientActionUrl: 'order_x', status: 'REQUIRES_PAYMENT' };
    });

    const out = await pay();

    expect(attemptsWhenCalled).toBe(1); // written ahead of the call
    expect(out.razorpay.orderId).toBe('order_x');
    expect(db.attempts[0]).toMatchObject({ status: 'CREATED', providerOrderId: 'order_x' });
    expect(db.row).toMatchObject({ status: 'PROCESSING', providerOrderId: 'order_x' });
  });

  it('created but the answer was lost: retries reuse that order, never a second one', async () => {
    const db = fakeDb();
    const rzp = fakeRazorpay();
    const { pay } = boot(db, rzp);

    rzp.set('lose-answer');
    await expect(pay()).rejects.toEqual(unconfirmed);
    expect(db.attempts[0].status).toBe('UNCERTAIN');

    // Razorpay's search has not caught up: the buyer is asked to wait, nothing is created.
    rzp.set('answer');
    await expect(pay()).rejects.toEqual(unconfirmed);
    await expect(pay()).rejects.toEqual(unconfirmed);

    rzp.catchUp();
    const out = await pay();

    expect(out.razorpay.orderId).toBe('order_1');
    expect(rzp.orders).toHaveLength(1);
    expect(rzp.provider.createPayment).toHaveBeenCalledTimes(1);
    expect(db.row.providerOrderId).toBe('order_1');
  });

  it('the lookup stays empty long past 60 seconds: still no new order', async () => {
    const db = fakeDb();
    const rzp = fakeRazorpay();
    const { pay } = boot(db, rzp);
    rzp.set('lose-answer');
    await expect(pay()).rejects.toEqual(unconfirmed);
    rzp.set('answer');

    for (const later of [61_000, 5 * 60_000, 30 * 60_000]) {
      age(db, later);
      await expect(pay()).rejects.toEqual(unconfirmed);
    }

    expect(rzp.provider.createPayment).toHaveBeenCalledTimes(1);
    expect(rzp.orders).toHaveLength(1);
    expect(db.attempts).toHaveLength(1);
    expect(db.attempts[0].status).toBe('UNCERTAIN');
  });

  it('many simultaneous "pay" requests: one attempt, one order, the same order for all', async () => {
    const db = fakeDb();
    const rzp = fakeRazorpay();
    // Two "replicas" sharing the database (and no Redis at all).
    const a = boot(db, rzp);
    const b = boot(db, rzp);

    const results = await Promise.all([a.pay(), b.pay(), a.pay(), b.pay(), a.pay(), b.pay()]);

    expect(new Set(results.map((r) => r.razorpay.orderId))).toEqual(new Set(['order_1']));
    expect(rzp.provider.createPayment).toHaveBeenCalledTimes(1);
    expect(rzp.orders).toHaveLength(1);
    expect(db.attempts).toHaveLength(1);
  });

  it('the API restarts mid-call: the attempt becomes UNCERTAIN, and no order is made blindly', async () => {
    const db = fakeDb();
    const rzp = fakeRazorpay();
    const first = boot(db, rzp);
    rzp.set('hang');
    // Razorpay made the order; this process dies before it hears back.
    void first.pay().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 10));
    expect(db.attempts[0].status).toBe('IN_FLIGHT');

    const restarted = boot(db, rzp);
    rzp.set('answer');
    age(db, 60_000); // the dead request's lease runs out

    await expect(restarted.pay()).rejects.toEqual(unconfirmed);
    expect(db.attempts[0].status).toBe('UNCERTAIN');
    expect(rzp.provider.createPayment).toHaveBeenCalledTimes(1);

    rzp.catchUp();
    const out = await restarted.pay();
    expect(out.razorpay.orderId).toBe('order_1');
    expect(rzp.orders).toHaveLength(1);
  });

  it('the worker restarts during reconciliation and still finds the order; the next pay uses it', async () => {
    const db = fakeDb();
    const rzp = fakeRazorpay();
    const api = boot(db, rzp);
    rzp.set('lose-answer');
    await expect(api.pay()).rejects.toEqual(unconfirmed);

    // Worker 1: Razorpay cannot be asked. Nothing changes but the check counter.
    rzp.searchDown(true);
    const w1 = boot(db, rzp).reconciler;
    expect(await w1.sweep()).toMatchObject({ checked: 1, located: 0, unreachable: 1 });
    expect(db.attempts[0].status).toBe('UNCERTAIN');

    // Worker restarts; Razorpay answers and its search has caught up.
    rzp.searchDown(false);
    rzp.catchUp();
    age(db, 60_000);
    const w2 = boot(db, rzp).reconciler;
    expect(await w2.sweep()).toMatchObject({ checked: 1, located: 1 });
    expect(db.attempts[0]).toMatchObject({ status: 'LOCATED', providerOrderId: 'order_1' });
    // The worker never writes the payment: the money split comes with the buyer's next pay.
    expect(db.row.providerOrderId).toBeNull();

    rzp.set('answer');
    const out = await api.pay();
    expect(out.razorpay.orderId).toBe('order_1');
    expect(db.row).toMatchObject({
      status: 'PROCESSING',
      providerOrderId: 'order_1',
      platformFeeMinor: 10000,
      organizerNetMinor: 140000,
    });
    expect(db.attempts[0].status).toBe('CREATED');
    expect(rzp.provider.createPayment).toHaveBeenCalledTimes(1);
  });

  it('the worker turns a request that died mid-call into UNCERTAIN on its own', async () => {
    const db = fakeDb();
    const rzp = fakeRazorpay();
    rzp.set('hang');
    void boot(db, rzp)
      .pay()
      .catch(() => undefined);
    await new Promise((r) => setTimeout(r, 10));
    age(db, 60_000);

    const report = await boot(db, rzp).reconciler.sweep();

    expect(report.leasesExpired).toBe(1);
    expect(db.attempts[0].status).toBe('UNCERTAIN');
  });

  it('the checkout signature is accepted for the recovered order and refused for any other', async () => {
    const db = fakeDb();
    const rzp = fakeRazorpay();
    const { orders, pay } = boot(db, rzp);
    rzp.set('lose-answer');
    await expect(pay()).rejects.toEqual(unconfirmed);
    rzp.set('answer');
    rzp.catchUp();
    await pay();
    const verify = jest.fn().mockReturnValue(true);
    Object.assign(rzp.provider, { verifyCheckoutSignature: verify });
    Object.assign(db, {
      booking: {
        findUnique: async () => ({
          id: 'bk_1',
          status: 'PENDING_PAYMENT',
          userId: null,
          organizationId: 'org_1',
          payment: { ...db.row },
        }),
      },
      paymentAttempt: { create: jest.fn() },
    });

    await expect(
      orders.verify('bk_1', {
        razorpay_order_id: 'order_1',
        razorpay_payment_id: 'pay_x',
        razorpay_signature: 'sig',
      }),
    ).resolves.toEqual({ status: 'processing', bookingId: 'bk_1' });
    await expect(
      orders.verify('bk_1', {
        razorpay_order_id: 'order_2',
        razorpay_payment_id: 'pay_y',
        razorpay_signature: 'sig',
      }),
    ).rejects.toMatchObject({ code: 'PAYMENT_WEBHOOK_INVALID' });
  });

  it('a refusal Razorpay made before acting closes the attempt; the next pay starts a new one', async () => {
    const db = fakeDb();
    const rzp = fakeRazorpay();
    const { pay } = boot(db, rzp);
    rzp.set('refuse');
    await expect(pay()).rejects.toMatchObject({ code: PaymentErrorCode.INVALID_REQUEST });
    expect(db.attempts[0].status).toBe('REJECTED');

    rzp.set('answer');
    const out = await pay();
    expect(out.razorpay.orderId).toBe('order_1');
    expect(db.attempts.map((a) => a.status)).toEqual(['REJECTED', 'CREATED']);
  });

  it('a provider outage: unreachable is an unknown outcome, and the lookup outage creates nothing', async () => {
    const db = fakeDb();
    const rzp = fakeRazorpay();
    const { pay } = boot(db, rzp);
    rzp.set('unreachable');
    await expect(pay()).rejects.toEqual(unconfirmed);
    expect(db.attempts[0].status).toBe('UNCERTAIN');

    rzp.set('answer');
    rzp.searchDown(true);
    await expect(pay()).rejects.toEqual(unconfirmed);
    expect(rzp.provider.createPayment).toHaveBeenCalledTimes(1);
  });

  it('an order from an EARLIER, closed attempt is never mistaken for the uncertain one', async () => {
    const db = fakeDb();
    const rzp = fakeRazorpay();
    const { pay } = boot(db, rzp);
    await pay(); // attempt 1 -> order_1, stored
    rzp.catchUp();
    // order_1's payment failed; the payment no longer holds a live order.
    Object.assign(db.row, { status: 'FAILED' });

    rzp.set('lose-answer');
    await expect(pay()).rejects.toEqual(unconfirmed); // attempt 2 made order_2, answer lost
    rzp.set('answer');
    // Only order_1 is searchable yet: it belongs to attempt 1 and must not be handed back.
    rzp.orders[1].visible = false;
    await expect(pay()).rejects.toEqual(unconfirmed);

    rzp.catchUp();
    const out = await pay();
    expect(out.razorpay.orderId).toBe('order_2');
    expect(rzp.orders).toHaveLength(2);
    expect(rzp.provider.createPayment).toHaveBeenCalledTimes(2);
  });

  it('a lost answer noted by the code before this table existed is honoured after the deploy', async () => {
    const db = fakeDb();
    const rzp = fakeRazorpay();
    db.row.metadata = { [ORDER_UNCERTAIN_KEY]: new Date(Date.now() - 600_000).toISOString() };
    const { pay } = boot(db, rzp);

    await expect(pay()).rejects.toEqual(unconfirmed);

    expect(rzp.provider.createPayment).not.toHaveBeenCalled();
    expect(db.attempts[0]).toMatchObject({ status: 'UNCERTAIN', failureCode: 'LEGACY_NOTE' });
  });
});
