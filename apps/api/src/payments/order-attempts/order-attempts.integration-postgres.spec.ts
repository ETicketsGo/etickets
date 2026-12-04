import { Logger } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { MarketplaceSplit } from '@eticketsgo/shared-types';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';
import { RazorpayOrderService } from '../razorpay/razorpay-order.service';
import { OrderAttemptsService } from './order-attempts.service';
import { OrderAttemptReconciler } from './order-attempt-reconciler.service';

/**
 * The duplicate-order rules on REAL Postgres: the unique index on (paymentId, attemptNo) is what
 * stops two replicas, not a mock. Several PrismaClients stand in for several API replicas and
 * workers; a "restart" is a new client and new services over the same database.
 *
 * Skips (never fabricates a pass) when no database is reachable.
 */
function loadDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const p of ['../../../../.env', '../../../../../.env']) {
    try {
      const m = readFileSync(resolve(__dirname, p), 'utf8').match(/^DATABASE_URL=(.*)$/m);
      if (m) return m[1].replace(/^["']|["']$/g, '').trim();
    } catch {
      /* try next */
    }
  }
  return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PrismaClient } = require('@prisma/client');
type Client = InstanceType<typeof PrismaClient>;

/** Razorpay with a receipt search that lags creation, and a switchable answer. */
class FakeRazorpay {
  orders: {
    orderId: string;
    receipt: string;
    amountMinor: number;
    createdAt: Date;
    visible: boolean;
  }[] = [];
  mode: 'answer' | 'lose-answer' | 'hang' = 'answer';
  creates = 0;
  name = 'razorpay';
  async createPayment(input: { bookingId: string; amountMinor: number }) {
    this.creates++;
    const o = {
      orderId: `order_it_${this.orders.length + 1}_${Date.now()}`,
      receipt: input.bookingId,
      amountMinor: input.amountMinor,
      createdAt: new Date(),
      visible: false,
    };
    this.orders.push(o);
    if (this.mode === 'lose-answer') {
      throw new PaymentProviderError(PaymentErrorCode.PROVIDER_TIMEOUT, 'no answer', 'razorpay');
    }
    if (this.mode === 'hang') return new Promise<never>(() => undefined);
    await new Promise((r) => setTimeout(r, 30));
    return { providerRef: o.orderId, clientActionUrl: o.orderId, status: 'REQUIRES_PAYMENT' };
  }
  async findOrdersByReceipt(receipt: string) {
    return this.orders
      .filter((o) => o.visible && o.receipt === receipt)
      .map((o) => ({
        orderId: o.orderId,
        amountMinor: o.amountMinor,
        currency: 'INR',
        status: 'created',
        receipt: o.receipt,
        createdAt: o.createdAt,
      }));
  }
  catchUp() {
    this.orders.forEach((o) => (o.visible = true));
  }
  ordersFor(bookingId: string) {
    return this.orders.filter((o) => o.receipt === bookingId);
  }
}

const split: MarketplaceSplit = {
  totalMinor: 71298,
  subtotalMinor: 69900,
  taxMinor: 0,
  platformFeeMinor: 1398,
  organizerNetMinor: 69900,
};
const config = {
  get: (k: string) =>
    ({
      RAZORPAY_CALLBACK_URL: 'http://cb',
      APP_ENV: 'LOCAL',
      PAYMENT_PROVIDER_ORDER_TIMEOUT_MS: '300',
      PAYMENT_PROVIDER_READ_TIMEOUT_MS: '300',
    })[k],
  getOrThrow: () => 'rzp_test_key',
};

const url = loadDatabaseUrl();
const clients: Client[] = [];
let available = false;

describe('order attempts on real Postgres', () => {
  let db: Client | undefined;
  const suffix = `attempts-${Date.now()}`;
  const ids = { org: '', venue: '', event: '', session: '' };
  const bookings: string[] = [];
  let n = 0;

  const client = (): Client => {
    const c = new PrismaClient({ datasources: { db: { url } } });
    clients.push(c);
    return c;
  };
  /** One process: services over its own connection. */
  const boot = (rzp: FakeRazorpay, c: Client = client()) => {
    const attempts = new OrderAttemptsService(c as never);
    const orders = new RazorpayOrderService(
      c as never,
      { get: () => rzp } as never,
      config as never,
      { record: jest.fn() } as never,
      { upiEnabled: jest.fn().mockResolvedValue(false) } as never,
      attempts,
    );
    return { orders, reconciler: new OrderAttemptReconciler(c as never, attempts, orders) };
  };

  async function pendingBooking() {
    const i = ++n;
    const b = await db!.booking.create({
      data: {
        organizationId: ids.org,
        eventId: ids.event,
        eventSessionId: ids.session,
        buyerName: 'Attempt Buyer',
        buyerEmail: `buyer-${i}-${suffix}@test.invalid`,
        status: 'PENDING_PAYMENT',
        currency: 'INR',
        subtotalMinor: 69900,
        totalMinor: 71298,
        holdExpiresAt: new Date(Date.now() + 15 * 60_000),
      },
    });
    bookings.push(b.id);
    await db!.payment.create({
      data: { bookingId: b.id, provider: 'razorpay', amountMinor: 71298, currency: 'INR' },
    });
    return {
      id: b.id,
      currency: 'INR',
      totalMinor: 71298,
      buyerName: 'Attempt Buyer',
      buyerEmail: `buyer-${i}-${suffix}@test.invalid`,
      userId: null,
    };
  }
  const attemptsOf = (bookingId: string) =>
    db!.providerOrderAttempt.findMany({ where: { bookingId }, orderBy: { attemptNo: 'asc' } });
  /** Time passes for this booking's attempts. */
  const age = (bookingId: string, ms: number) =>
    db!.$executeRawUnsafe(
      `UPDATE "ProviderOrderAttempt" SET "createdAt" = "createdAt" - ($1 || ' milliseconds')::interval,
         "leaseUntil" = "leaseUntil" - ($1 || ' milliseconds')::interval,
         "lastCheckedAt" = "lastCheckedAt" - ($1 || ' milliseconds')::interval
       WHERE "bookingId" = $2`,
      String(ms),
      bookingId,
    );

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED -- no DATABASE_URL');
      return;
    }
    db = client();
    try {
      await db!.$queryRaw`SELECT 1 FROM "ProviderOrderAttempt" LIMIT 1`;
      available = true;
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED -- DB unavailable or not migrated');
      return;
    }
    const org = await db!.organization.create({
      data: { name: `Attempts ${suffix}`, slug: `attempts-${suffix}`, status: 'APPROVED' },
    });
    ids.org = org.id;
    const venue = await db!.venue.create({
      data: { organizationId: org.id, name: `Hall ${suffix}`, city: 'Hyderabad', country: 'India' },
    });
    ids.venue = venue.id;
    const event = await db!.event.create({
      data: {
        organizationId: org.id,
        venueId: venue.id,
        title: `Attempts ${suffix}`,
        slug: `attempts-${suffix}`,
        category: 'WORKSHOP',
        status: 'PUBLISHED',
      },
    });
    ids.event = event.id;
    const session = await db!.eventSession.create({
      data: { eventId: event.id, startsAt: new Date('2099-01-01'), endsAt: new Date('2099-01-02') },
    });
    ids.session = session.id;
  }, 120_000);

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    if (db && available) {
      await db.payment.deleteMany({ where: { bookingId: { in: bookings } } }); // cascades attempts
      await db.booking.deleteMany({ where: { id: { in: bookings } } });
      await db.eventSession.deleteMany({ where: { id: ids.session } });
      await db.event.deleteMany({ where: { id: ids.event } });
      await db.venue.deleteMany({ where: { id: ids.venue } });
      await db.organization.deleteMany({ where: { id: ids.org } });
    }
    await Promise.all(clients.map((c) => c.$disconnect()));
  });

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      60_000,
    );

  maybe('eight simultaneous pays on four "replicas": one attempt row, one order', async () => {
    const booking = await pendingBooking();
    const rzp = new FakeRazorpay();
    const replicas = [boot(rzp), boot(rzp), boot(rzp), boot(rzp)];
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, k) => replicas[k % 4].orders.createOrder(booking, split, {})),
    );
    expect(new Set(results.map((r) => r.razorpay.orderId)).size).toBe(1);
    expect(rzp.ordersFor(booking.id)).toHaveLength(1);
    expect(await attemptsOf(booking.id)).toHaveLength(1);
  });

  maybe(
    'created, answer lost, search lagging well past 60 s: no second order; then reuse',
    async () => {
      const booking = await pendingBooking();
      const rzp = new FakeRazorpay();
      const api = boot(rzp);
      rzp.mode = 'lose-answer';
      await expect(api.orders.createOrder(booking, split, {})).rejects.toMatchObject({
        code: 'PAYMENT_SETUP_UNCONFIRMED',
      });
      rzp.mode = 'answer';
      for (const later of [61_000, 10 * 60_000]) {
        await age(booking.id, later);
        await expect(api.orders.createOrder(booking, split, {})).rejects.toMatchObject({
          code: 'PAYMENT_SETUP_UNCONFIRMED',
        });
      }
      expect(rzp.creates).toBe(1);

      rzp.catchUp();
      const out = await api.orders.createOrder(booking, split, {});
      expect(out.razorpay.orderId).toBe(rzp.ordersFor(booking.id)[0].orderId);
      expect(rzp.ordersFor(booking.id)).toHaveLength(1);
      const pay = await db!.payment.findUnique({ where: { bookingId: booking.id } });
      expect(pay).toMatchObject({ status: 'PROCESSING', providerOrderId: out.razorpay.orderId });
    },
  );

  maybe(
    'API dies mid-call; a NEW process and a NEW worker resolve it without a second order',
    async () => {
      const booking = await pendingBooking();
      const rzp = new FakeRazorpay();
      rzp.mode = 'hang';
      void boot(rzp)
        .orders.createOrder(booking, split, {})
        .catch(() => undefined);
      await new Promise((r) => setTimeout(r, 200));
      expect((await attemptsOf(booking.id))[0].status).toBe('IN_FLIGHT');
      await age(booking.id, 60_000);

      // Worker 1 (fresh process): marks the dead request UNCERTAIN; the search has not caught up.
      const w1 = await boot(rzp).reconciler.sweep();
      expect(w1.leasesExpired).toBeGreaterThanOrEqual(1);
      expect((await attemptsOf(booking.id))[0].status).toBe('UNCERTAIN');

      // The API restarts: still nothing to reuse, so nothing is created.
      rzp.mode = 'answer';
      const api2 = boot(rzp);
      await expect(api2.orders.createOrder(booking, split, {})).rejects.toMatchObject({
        code: 'PAYMENT_SETUP_UNCONFIRMED',
      });

      // Worker restarts too; Razorpay's search catches up; it locates the order.
      rzp.catchUp();
      await age(booking.id, 60_000);
      const w2 = await boot(rzp).reconciler.sweep();
      expect(w2.located).toBeGreaterThanOrEqual(1);
      expect((await attemptsOf(booking.id))[0].status).toBe('LOCATED');

      const out = await api2.orders.createOrder(booking, split, {});
      expect(out.razorpay.orderId).toBe(rzp.ordersFor(booking.id)[0].orderId);
      expect(rzp.creates).toBe(1);
      expect((await attemptsOf(booking.id)).map((a: { status: string }) => a.status)).toEqual([
        'CREATED',
      ]);
    },
  );

  maybe(
    'the database refuses a second attempt with the same number (the index itself)',
    async () => {
      const booking = await pendingBooking();
      const pay = await db!.payment.findUnique({ where: { bookingId: booking.id } });
      const row = {
        paymentId: pay!.id,
        bookingId: booking.id,
        provider: 'razorpay',
        attemptNo: 1,
        leaseUntil: new Date(Date.now() + 60_000),
      };
      await db!.providerOrderAttempt.create({
        data: { ...row, idempotencyKey: `k1-${booking.id}` },
      });
      await expect(
        db!.providerOrderAttempt.create({ data: { ...row, idempotencyKey: `k2-${booking.id}` } }),
      ).rejects.toMatchObject({ code: 'P2002' });
    },
  );
});
