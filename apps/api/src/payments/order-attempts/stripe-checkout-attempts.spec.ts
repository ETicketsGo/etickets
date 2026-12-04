import { Logger } from '@nestjs/common';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';
import { PaymentsService } from '../payments.service';
import { AddOnInventoryService } from '../../commerce/addon-inventory.service';
import { MetricsService } from '../../metrics/metrics.service';
import { BookingReferenceService } from '../../bookings/booking-reference.service';
import { OrderAttemptsService } from './order-attempts.service';
import { fakeOrderAttemptDb, type Row } from '../test-support/order-attempt-memory-db';

/**
 * Stripe Checkout under the same durable rules, through the real `createIntent`.
 *
 * The fake orchestrator behaves like Stripe's idempotency: a key it has seen returns the Session
 * it made (and refuses different parameters); a request that failed validation saves nothing.
 */

function fakeStripe() {
  const byKey = new Map<string, { id: string; expiresAt: number }>();
  const sessions: { id: string; open: boolean }[] = [];
  let behaviour: 'answer' | 'lose-answer' | 'down' | 'refuse' = 'answer';
  const createPayment = jest.fn(
    async (_ctx: unknown, input: { idempotencyKey: string; expiresAt: Date }) => {
      const key = `${input.idempotencyKey}:${Math.floor(input.expiresAt.getTime() / 1000)}`;
      const b = behaviour;
      if (b === 'down') {
        throw new PaymentProviderError(PaymentErrorCode.PROVIDER_UNAVAILABLE, 'down', 'stripe');
      }
      if (b === 'refuse') {
        throw new PaymentProviderError(PaymentErrorCode.INVALID_REQUEST, 'bad', 'stripe');
      }
      let s = byKey.get(input.idempotencyKey);
      if (s && s.expiresAt !== input.expiresAt.getTime()) {
        throw new PaymentProviderError(PaymentErrorCode.DUPLICATE, 'params differ', 'stripe');
      }
      if (!s) {
        s = { id: `cs_${sessions.length + 1}`, expiresAt: input.expiresAt.getTime() };
        byKey.set(input.idempotencyKey, s);
        sessions.push({ id: s.id, open: true });
      }
      void key;
      if (b === 'lose-answer') {
        throw new PaymentProviderError(PaymentErrorCode.PROVIDER_TIMEOUT, 'no answer', 'stripe');
      }
      return {
        provider: 'stripe',
        intent: {
          providerRef: s.id,
          providerOrderId: s.id,
          clientActionUrl: `https://checkout.stripe.test/${s.id}`,
          status: 'REQUIRES_PAYMENT',
        },
      };
    },
  );
  const adapter = {
    name: 'stripe',
    resumeCheckout: jest.fn(async (id: string) =>
      sessions.find((s) => s.id === id)?.open ? `https://checkout.stripe.test/${id}` : null,
    ),
  };
  return { sessions, createPayment, adapter, set: (b: typeof behaviour) => (behaviour = b) };
}

const future = new Date(Date.now() + 86_400_000);

function world() {
  const db = fakeOrderAttemptDb({
    id: 'pay_s1',
    bookingId: 'bk_s1',
    status: 'REQUIRES_PAYMENT',
    provider: 'mock',
    providerOrderId: null,
    providerRef: null,
    amountMinor: 5000,
    currency: 'USD',
    metadata: null,
  });
  const stripe = fakeStripe();
  const booking = () => ({
    id: 'bk_s1',
    status: 'PENDING_PAYMENT',
    userId: null,
    buyerName: 'Ada',
    buyerEmail: 'ada@example.test',
    currency: 'USD',
    totalMinor: 5000,
    subtotalMinor: 5000,
    organizerFeeMinor: 0,
    discountMinor: 0,
    eventId: 'ev_1',
    seatBased: false,
    paymentMethod: 'ONLINE',
    holdExpiresAt: new Date(Date.now() + 10 * 60_000),
    payment: { ...db.row },
    event: {
      organizationId: 'org_1',
      isFree: false,
      venue: { country: 'US' },
      status: 'PUBLISHED',
      experienceType: 'EVENT',
      organization: { status: 'APPROVED', name: 'Org' },
    },
    eventSession: { status: 'SCHEDULED', startsAt: future },
  });
  Object.assign(db, { booking: { findUnique: jest.fn(async () => booking()) } });
  const config = {
    get: jest.fn(
      (k: string) => ({ APP_ENV: 'LOCAL', PAYMENT_PROVIDER_ORDER_TIMEOUT_MS: '200' })[k],
    ),
  };
  const build = () => {
    const attempts = new OrderAttemptsService(db as never);
    (attempts as unknown as { sleep: (ms: number) => Promise<void> }).sleep = () =>
      new Promise((r) => setTimeout(r, 2));
    const service = new PaymentsService(
      db as never,
      {} as never,
      {} as never,
      { createPayment: stripe.createPayment } as never,
      { get: jest.fn(() => stripe.adapter) } as never,
      { record: jest.fn() } as never,
      {} as never,
      {} as never,
      new AddOnInventoryService(),
      new MetricsService(),
      new BookingReferenceService(),
      {} as never,
      config as never,
      {} as never,
      { createOrder: jest.fn() } as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      attempts,
    );
    return {
      pay: async () =>
        (await service.createIntent('bk_s1')) as {
          providerOrderId?: string;
          clientActionUrl: string;
        },
    };
  };
  return { db, stripe, build };
}

const unconfirmed = expect.objectContaining({ code: 'PAYMENT_SETUP_UNCONFIRMED' });

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('durable duplicate-checkout prevention (Stripe)', () => {
  it('opens one Session under the attempt key and stores it with the attempt', async () => {
    const { db, stripe, build } = world();
    const out = await build().pay();
    expect(out.clientActionUrl).toBe('https://checkout.stripe.test/cs_1');
    expect(stripe.createPayment.mock.calls[0][1].idempotencyKey).toBe('ord_bk_s1_1');
    expect(db.attempts[0]).toMatchObject({ status: 'CREATED', providerOrderId: 'cs_1' });
    expect((db.attempts[0] as Row).requestExpiresAt).toBeInstanceOf(Date);
    expect(db.row).toMatchObject({ status: 'PROCESSING', providerOrderId: 'cs_1' });
  });

  it('lost answer: the retry replays the SAME request and gets the SAME Session', async () => {
    const { db, stripe, build } = world();
    const api = build();
    stripe.set('lose-answer');
    await expect(api.pay()).rejects.toEqual(unconfirmed);
    expect(db.attempts[0].status).toBe('UNCERTAIN');

    stripe.set('answer');
    const out = await api.pay();

    expect(out.providerOrderId).toBe('cs_1');
    expect(stripe.sessions).toHaveLength(1);
    // Same key AND same deadline on the replay - Stripe refuses a key reused with new parameters.
    const [first, replay] = stripe.createPayment.mock.calls.map((c) => c[1]);
    expect(replay.idempotencyKey).toBe(first.idempotencyKey);
    expect(replay.expiresAt.getTime()).toBe(first.expiresAt.getTime());
  });

  it('a retry long after the lost answer (past any 5-minute bucket) still makes no second Session', async () => {
    const { db, stripe, build } = world();
    const api = build();
    stripe.set('lose-answer');
    await expect(api.pay()).rejects.toEqual(unconfirmed);
    for (const a of db.attempts) a.createdAt = new Date(Date.now() - 12 * 60_000);
    stripe.set('answer');

    await api.pay();

    expect(stripe.sessions).toHaveLength(1);
  });

  it('many simultaneous "pay" requests: one Session for all of them', async () => {
    const { stripe, build } = world();
    const a = build();
    const b = build();
    const results = await Promise.allSettled([a.pay(), b.pay(), a.pay(), b.pay()]);
    const ids = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.providerOrderId] : []));
    expect(ids).toEqual(['cs_1', 'cs_1', 'cs_1', 'cs_1']);
    expect(stripe.sessions).toHaveLength(1);
    expect(stripe.createPayment).toHaveBeenCalledTimes(1);
  });

  it('an API restart after a lost answer: the new process replays the stored request', async () => {
    const { db, stripe, build } = world();
    stripe.set('lose-answer');
    await expect(build().pay()).rejects.toEqual(unconfirmed);
    stripe.set('answer');
    const restarted = build();
    const out = await restarted.pay();
    expect(out.providerOrderId).toBe('cs_1');
    expect(stripe.sessions).toHaveLength(1);
    expect(db.attempts).toHaveLength(1);
  });

  it('Stripe down during the replay: still unconfirmed, nothing new', async () => {
    const { stripe, build } = world();
    const api = build();
    stripe.set('lose-answer');
    await expect(api.pay()).rejects.toEqual(unconfirmed);
    stripe.set('down');
    await expect(api.pay()).rejects.toEqual(unconfirmed);
    await expect(api.pay()).rejects.toEqual(unconfirmed);
    expect(stripe.sessions).toHaveLength(1);
  });

  it('a replay Stripe refuses before acting proves the first never ran: one fresh attempt follows', async () => {
    const { db, stripe, build } = world();
    const api = build();
    stripe.set('down'); // never reached Stripe, but we cannot know that
    await expect(api.pay()).rejects.toEqual(unconfirmed);
    expect(stripe.sessions).toHaveLength(0);

    // The replay is refused (e.g. its deadline is now too close): Stripe saved nothing under it.
    stripe.set('refuse');
    stripe.createPayment.mockImplementationOnce(async () => {
      throw new PaymentProviderError(PaymentErrorCode.INVALID_REQUEST, 'expires_at', 'stripe');
    });
    stripe.set('answer');
    const out = await api.pay();

    expect(db.attempts.map((a) => a.status)).toEqual(['REJECTED', 'CREATED']);
    expect(out.providerOrderId).toBe('cs_1');
    expect(stripe.sessions).toHaveLength(1);
  });

  it('a closed Session is replaced by a new attempt, never handed back', async () => {
    const { db, stripe, build } = world();
    const api = build();
    await api.pay();
    stripe.sessions[0].open = false; // expired or closed at Stripe
    const out = await api.pay();
    expect(out.providerOrderId).toBe('cs_2');
    expect(db.attempts.map((a) => a.status)).toEqual(['CREATED', 'CREATED']);
  });
});
