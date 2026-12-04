import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../app.module';
import { BookingsService } from '../../bookings/bookings.service';
import { PaymentsService } from '../payments.service';
import { PaymentProviderResolver } from '../provider/payment-provider.resolver';
import type { ProviderRefundRecord } from '../provider/payment-provider.interface';
import { LateCaptureService } from './late-capture.service';
import { CancelledCheckoutResolverService } from './cancelled-checkout-resolver.service';

/**
 * integration-real-postgres - a buyer cancels while the payment checkout is still open (2026-12).
 *
 * The real booking cancel, confirmation path, late-capture workflow and resolver, a real
 * database, and a FAKE Razorpay behind the provider resolver (no real provider is called). The
 * fake counts refund calls, so "refunded once" is a count.
 *
 *   1. Cancel before any payment attempt: no provider call, payment failed as before.
 *   2. Provider shows no payment: cancelled, payment FAILED / CHECKOUT_CANCELLED.
 *   3. Attempt in progress at cancel: cancelled, payment left PROCESSING; the resolver closes it
 *      once the attempt fails, and a second run changes nothing.
 *   4. Provider down at cancel: payment left PROCESSING, no status change; the capture found
 *      later goes to the late-capture workflow once (two resolver runs), refunded once.
 *   5. Already captured at cancel: refused, and the booking is confirmed instead.
 *   6. Capture arriving after a cancel: one late capture, one refund, one notification.
 *   7. Cancel racing a capture webhook: confirmed or cancelled-and-refunded, never both.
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

type FakePayment = { status: string; amountMinor: number; currency: string; orderId: string };

/** A fake Razorpay account: orders' payment attempts, their refunds, and an outage switch. */
class FakeRazorpay {
  payments = new Map<string, FakePayment>();
  refunds = new Map<string, ProviderRefundRecord[]>();
  refundCalls: Array<{ providerRef: string; amountMinor: number; key?: string }> = [];
  orderLookups: string[] = [];
  lookupDown = false;
  private n = 0;

  private view(ref: string, p: FakePayment) {
    return {
      providerRef: ref,
      status:
        p.status === 'captured'
          ? 'CAPTURED'
          : p.status === 'refunded'
            ? 'REFUNDED'
            : p.status === 'created'
              ? 'PENDING'
              : 'FAILED',
      amountMinor: p.amountMinor,
      currency: p.currency,
      rawStatus: p.status,
      orderId: p.orderId,
    } as never;
  }

  async findOrderPayments(orderId: string) {
    this.orderLookups.push(orderId);
    if (this.lookupDown) throw new Error('razorpay timeout');
    return [...this.payments.entries()]
      .filter(([, p]) => p.orderId === orderId)
      .map(([ref, p]) => this.view(ref, p));
  }

  async getPayment(ref: string) {
    if (this.lookupDown) throw new Error('razorpay timeout');
    const p = this.payments.get(ref);
    if (!p) throw new Error(`no payment ${ref}`);
    return this.view(ref, p);
  }

  async findPaymentRefunds(ref: string): Promise<ProviderRefundRecord[]> {
    if (this.lookupDown) throw new Error('razorpay timeout');
    return [...(this.refunds.get(ref) ?? [])];
  }

  async refund(input: { providerRef: string; amountMinor: number; idempotencyKey?: string }) {
    this.refundCalls.push({
      providerRef: input.providerRef,
      amountMinor: input.amountMinor,
      key: input.idempotencyKey,
    });
    const existing = this.refunds.get(input.providerRef) ?? [];
    if (input.idempotencyKey && existing.some((r) => r.idempotencyKey === input.idempotencyKey)) {
      throw new Error('Duplicate receipt found for this refund request.');
    }
    const rec: ProviderRefundRecord = {
      refundRef: `rfnd_fake_${++this.n}`,
      amountMinor: input.amountMinor,
      status: 'PROCESSING',
      idempotencyKey: input.idempotencyKey ?? null,
      createdAt: new Date(),
    };
    this.refunds.set(input.providerRef, [...existing, rec]);
    return { providerRef: rec.refundRef, status: rec.status };
  }

  process(ref: string) {
    this.refunds.set(
      ref,
      (this.refunds.get(ref) ?? []).map((r) => ({ ...r, status: 'COMPLETED' as const })),
    );
  }
}

describe('integration-real-postgres: cancelling while the payment checkout is open', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let app: INestApplication | undefined;
  let available = false;
  let bookingsService: BookingsService;
  let payments: PaymentsService;
  let late: LateCaptureService;
  let resolverRun: CancelledCheckoutResolverService;
  let fake: FakeRazorpay;

  const suffix = `cancelrecon-${Date.now()}`;
  const ids = { org: '', venue: '', event: '', session: '' };
  const ticketTypes: string[] = [];
  const bookings: string[] = [];
  const emails: string[] = [];
  let n = 0;

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED -- no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db!.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED -- DB unavailable');
      return;
    }
    process.env.DATABASE_URL = url;
    process.env.APP_ENV = process.env.APP_ENV ?? 'LOCAL';

    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    await app.init();
    bookingsService = app.get(BookingsService);
    payments = app.get(PaymentsService);
    late = app.get(LateCaptureService);
    jest.spyOn(late, 'mode').mockReturnValue('AUTO');
    resolverRun = app.get(CancelledCheckoutResolverService);

    fake = new FakeRazorpay();
    const resolver = app.get(PaymentProviderResolver);
    const original = resolver.get.bind(resolver);
    jest
      .spyOn(resolver, 'get')
      .mockImplementation((name: string) =>
        name === 'razorpay' ? (fake as never) : original(name),
      );

    const org = await db!.organization.create({
      data: { name: `Cancel ${suffix}`, slug: `cancel-${suffix}`, status: 'APPROVED' },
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
        title: `Show ${suffix}`,
        slug: `show-${suffix}`,
        category: 'WORKSHOP',
        status: 'PUBLISHED',
      },
    });
    ids.event = event.id;
    const session = await db!.eventSession.create({
      data: { eventId: event.id, startsAt: new Date('2099-01-01'), endsAt: new Date('2099-01-02') },
    });
    ids.session = session.id;
  }, 180_000);

  afterAll(async () => {
    if (db && available) {
      const where = { bookingId: { in: bookings } };
      const lcs = await db.lateCapture.findMany({
        where,
        select: { id: true, discrepancyId: true },
      });
      await db.lateCapture.deleteMany({ where }).catch(() => undefined);
      await db.reconciliationDiscrepancy
        .deleteMany({
          where: {
            OR: [
              {
                id: {
                  in: lcs
                    .map((l: { discrepancyId: string | null }) => l.discrepancyId)
                    .filter(Boolean),
                },
              },
              { detail: { contains: suffix } },
              { entityRef: { contains: suffix } },
            ],
          },
        })
        .catch(() => undefined);
      await db.notification
        .deleteMany({ where: { toEmail: { in: emails } } })
        .catch(() => undefined);
      await db.auditLog
        .deleteMany({
          where: {
            OR: [
              { organizationId: ids.org },
              { entityId: { in: [...bookings, ...lcs.map((l: { id: string }) => l.id)] } },
            ],
          },
        })
        .catch(() => undefined);
      await db.receipt.deleteMany({ where }).catch(() => undefined);
      await db.ticket.deleteMany({ where }).catch(() => undefined);
      await db.paymentAttempt.deleteMany({ where: { payment: where } }).catch(() => undefined);
      await db.payment.deleteMany({ where }).catch(() => undefined);
      await db.bookingItem.deleteMany({ where }).catch(() => undefined);
      await db.booking.deleteMany({ where: { id: { in: bookings } } }).catch(() => undefined);
      await db.ticketInventory
        .deleteMany({ where: { ticketTypeId: { in: ticketTypes } } })
        .catch(() => undefined);
      await db.ticketType.deleteMany({ where: { id: { in: ticketTypes } } }).catch(() => undefined);
      await db.eventSession.deleteMany({ where: { eventId: ids.event } }).catch(() => undefined);
      await db.event.deleteMany({ where: { id: ids.event } }).catch(() => undefined);
      await db.venue.deleteMany({ where: { id: ids.venue } }).catch(() => undefined);
      await db.settlement?.deleteMany({ where: { eventId: ids.event } }).catch(() => undefined);
      await db.organization.deleteMany({ where: { id: ids.org } }).catch(() => undefined);
      await db.$disconnect();
    }
    if (app) await app.close();
  }, 120_000);

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(
      name,
      async () => {
        if (!available) return;
        fake.refundCalls = [];
        fake.orderLookups = [];
        fake.lookupDown = false;
        await fn();
      },
      60_000,
    );

  /** A guest's unpaid booking holding one ticket, its payment at the given stage. */
  async function pendingBooking(opts: { opened: boolean }) {
    const i = ++n;
    const tt = await db!.ticketType.create({
      data: { eventSessionId: ids.session, name: `GA ${i}`, priceMinor: 50000, quantityTotal: 10 },
    });
    ticketTypes.push(tt.id);
    await db!.ticketInventory.upsert({
      where: { ticketTypeId: tt.id },
      create: { ticketTypeId: tt.id, quantityTotal: 10, quantitySold: 0, quantityHeld: 1 },
      update: { quantityTotal: 10, quantitySold: 0, quantityHeld: 1 },
    });
    const email = `buyer-${i}-${suffix}@test.invalid`;
    emails.push(email);
    const total = 51000;
    const b = await db!.booking.create({
      data: {
        organizationId: ids.org,
        eventId: ids.event,
        eventSessionId: ids.session,
        buyerName: 'Cancel Buyer',
        buyerEmail: email,
        status: 'PENDING_PAYMENT',
        currency: 'INR',
        subtotalMinor: 50000,
        paymentFeeMinor: 1000,
        customerFeeMinor: 1000,
        totalMinor: total,
        seatBased: false,
        holdExpiresAt: new Date(Date.now() + 10 * 60_000),
        items: {
          create: [
            { ticketTypeId: tt.id, quantity: 1, unitPriceMinor: 50000, lineTotalMinor: 50000 },
          ],
        },
      },
    });
    bookings.push(b.id);
    const orderId = `order_${suffix}_${i}`;
    await db!.payment.create({
      data: {
        bookingId: b.id,
        provider: 'razorpay',
        status: opts.opened ? 'PROCESSING' : 'REQUIRES_PAYMENT',
        amountMinor: total,
        currency: 'INR',
        ...(opts.opened ? { providerRef: orderId, providerOrderId: orderId } : {}),
      },
    });
    const payId = `pay_${suffix}_${i}`;
    return { bookingId: b.id, ticketTypeId: tt.id, orderId, payId, total, email };
  }

  type Fixture = Awaited<ReturnType<typeof pendingBooking>>;

  function captureAt(f: Fixture, status = 'captured') {
    fake.payments.set(f.payId, {
      status,
      amountMinor: f.total,
      currency: 'INR',
      orderId: f.orderId,
    });
  }

  async function webhook(f: Fixture) {
    return payments.processVerifiedEvent({
      type: 'payment.succeeded',
      bookingId: f.bookingId,
      providerRef: f.payId,
      amountMinor: f.total,
      currency: 'INR',
      checkoutSessionId: f.orderId,
    });
  }

  const bookingOf = (id: string) => db!.booking.findUniqueOrThrow({ where: { id } });
  const paymentOf = (bookingId: string) => db!.payment.findUniqueOrThrow({ where: { bookingId } });
  const heldOf = async (ticketTypeId: string) =>
    (await db!.ticketInventory.findUniqueOrThrow({ where: { ticketTypeId } })).quantityHeld;
  const audits = (bookingId: string, action: string) =>
    db!.auditLog.count({ where: { entityId: bookingId, action } });
  const inMinutes = (m: number) => new Date(Date.now() + m * 60_000);

  /**
   * The customer messages sent, one per intent: a message fans out to one row per channel,
   * so "one notification" is one intent key.
   */
  async function stagesSent(email: string): Promise<string[]> {
    const rows = await db!.notification.findMany({
      where: { toEmail: email, type: 'LATE_PAYMENT_UPDATE' },
      select: { payload: true, intentKey: true },
    });
    const byIntent = new Map<string, string>();
    for (const r of rows as Array<{ payload: { stage: string }; intentKey: string | null }>) {
      byIntent.set(r.intentKey ?? r.payload.stage, r.payload.stage);
    }
    return [...byIntent.values()].sort();
  }

  /** Drive a late capture to a processed refund, as the worker would. */
  async function refundThrough(bookingId: string, payId: string) {
    const lc = await db!.lateCapture.findFirstOrThrow({ where: { bookingId } });
    await late.advance(lc.id);
    fake.process(payId);
    await db!.lateCapture.update({ where: { id: lc.id }, data: { nextAttemptAt: new Date() } });
    await late.advance(lc.id);
    return db!.lateCapture.findFirstOrThrow({ where: { bookingId } });
  }

  maybe('1. cancel before any payment attempt: no provider call', async () => {
    const f = await pendingBooking({ opened: false });
    await bookingsService.cancelUnpaidAsGuest(f.bookingId);
    expect((await bookingOf(f.bookingId)).status).toBe('CANCELLED');
    expect(await paymentOf(f.bookingId)).toMatchObject({ status: 'FAILED', failureCode: null });
    expect(await heldOf(f.ticketTypeId)).toBe(0);
    expect(fake.orderLookups).toEqual([]);
  });

  maybe('2. provider shows no payment: cancelled and closed as CHECKOUT_CANCELLED', async () => {
    const f = await pendingBooking({ opened: true });
    await bookingsService.cancelUnpaidAsGuest(f.bookingId);
    expect((await bookingOf(f.bookingId)).status).toBe('CANCELLED');
    expect(await paymentOf(f.bookingId)).toMatchObject({
      status: 'FAILED',
      failureCode: 'CHECKOUT_CANCELLED',
    });
    expect(await heldOf(f.ticketTypeId)).toBe(0);
    expect(await audits(f.bookingId, 'PAYMENT_CHECKOUT_CANCELLED')).toBe(1);
  });

  maybe('3. attempt in progress: left open, then closed by the resolver exactly once', async () => {
    const f = await pendingBooking({ opened: true });
    captureAt(f, 'created');
    await bookingsService.cancelUnpaidAsGuest(f.bookingId);
    expect((await bookingOf(f.bookingId)).status).toBe('CANCELLED');
    expect(await heldOf(f.ticketTypeId)).toBe(0);
    expect((await paymentOf(f.bookingId)).status).toBe('PROCESSING');
    expect(await audits(f.bookingId, 'PAYMENT_CHECKOUT_AWAITING_RECONCILIATION')).toBe(1);

    // Still in progress at the next run: nothing changes, one more attempt recorded.
    await resolverRun.run(inMinutes(2), 1000);
    expect((await paymentOf(f.bookingId)).status).toBe('PROCESSING');
    expect(await audits(f.bookingId, 'PAYMENT_CHECKOUT_AWAITING_RECONCILIATION')).toBe(2);

    // The buyer never approved it: the attempt fails at Razorpay, and the next run closes it.
    captureAt(f, 'failed');
    await resolverRun.run(inMinutes(10), 1000);
    expect(await paymentOf(f.bookingId)).toMatchObject({
      status: 'FAILED',
      failureCode: 'CHECKOUT_CANCELLED',
    });
    // Idempotent: a second run finds nothing to do.
    const lookups = fake.orderLookups.length;
    await resolverRun.run(inMinutes(60), 1000);
    expect(fake.orderLookups.length).toBe(lookups);
    expect(await audits(f.bookingId, 'PAYMENT_CHECKOUT_CANCELLED')).toBe(1);
  });

  maybe(
    '4. provider down at cancel, capture found later: one late capture, one refund',
    async () => {
      const f = await pendingBooking({ opened: true });
      fake.lookupDown = true;
      await bookingsService.cancelUnpaidAsGuest(f.bookingId);
      expect((await bookingOf(f.bookingId)).status).toBe('CANCELLED');
      expect((await paymentOf(f.bookingId)).status).toBe('PROCESSING');

      // Still down: no status change.
      await resolverRun.run(inMinutes(2), 1000);
      expect((await paymentOf(f.bookingId)).status).toBe('PROCESSING');

      // Back up, and the buyer had paid: handed to the late-capture workflow, twice over.
      fake.lookupDown = false;
      captureAt(f);
      await resolverRun.run(inMinutes(10), 1000);
      await resolverRun.run(inMinutes(30), 1000);
      expect(await db!.lateCapture.count({ where: { bookingId: f.bookingId } })).toBe(1);
      expect((await bookingOf(f.bookingId)).status).toBe('CANCELLED');

      const lc = await refundThrough(f.bookingId, f.payId);
      expect(lc).toMatchObject({ kind: 'UNPAYABLE_BOOKING', state: 'REFUND_PROCESSED' });
      expect(fake.refundCalls).toHaveLength(1);
      expect(await paymentOf(f.bookingId)).toMatchObject({
        status: 'FAILED',
        failureCode: 'LATE_CAPTURE_REFUNDED',
        refundedMinor: 0,
      });
      // The closed payment is no longer a candidate, and the refund is never repeated.
      await resolverRun.run(inMinutes(60), 1000);
      await late.processDue();
      expect(fake.refundCalls).toHaveLength(1);
    },
  );

  maybe('5. already captured at cancel: refused, and the booking confirms', async () => {
    const f = await pendingBooking({ opened: true });
    captureAt(f);
    await expect(bookingsService.cancelUnpaidAsGuest(f.bookingId)).rejects.toMatchObject({
      code: 'BOOKING_PAYMENT_RECEIVED',
    });
    expect((await bookingOf(f.bookingId)).status).toBe('CONFIRMED');
    expect((await paymentOf(f.bookingId)).status).toBe('SUCCEEDED');
    expect(await db!.lateCapture.count({ where: { bookingId: f.bookingId } })).toBe(0);
    // The webhook arriving afterwards is the same capture: nothing new.
    await webhook(f);
    expect(await db!.lateCapture.count({ where: { bookingId: f.bookingId } })).toBe(0);
  });

  maybe('6. capture after a cancel: one late capture, one refund, one notification', async () => {
    const f = await pendingBooking({ opened: true });
    await bookingsService.cancelUnpaidAsGuest(f.bookingId);
    expect((await paymentOf(f.bookingId)).failureCode).toBe('CHECKOUT_CANCELLED');

    // Razorpay order left open: the buyer pays anyway, and the webhook arrives twice.
    captureAt(f);
    await expect(webhook(f)).resolves.toMatchObject({ status: 'captured_on_unpayable_booking' });
    await webhook(f);
    expect(await db!.lateCapture.count({ where: { bookingId: f.bookingId } })).toBe(1);

    const lc = await db!.lateCapture.findFirstOrThrow({ where: { bookingId: f.bookingId } });
    await late.advance(lc.id);
    expect(fake.refundCalls).toHaveLength(1);
    expect(await stagesSent(f.email)).toEqual(['REFUND_INITIATED']);
    // The resolver does not touch a payment the late-capture workflow owns.
    await resolverRun.run(inMinutes(10), 1000);
    expect(fake.refundCalls).toHaveLength(1);
    expect((await bookingOf(f.bookingId)).status).toBe('CANCELLED');
  });

  maybe('7. cancel racing a capture webhook: confirmed or refunded, never both', async () => {
    for (let round = 0; round < 3; round++) {
      const f = await pendingBooking({ opened: true });
      // The provider has not listed the capture when the cancel asks; the webhook brings it.
      fake.payments.delete(f.payId);
      const cancel = bookingsService.cancelUnpaidAsGuest(f.bookingId).then(
        () => 'cancelled',
        (e: { code?: string }) => e?.code ?? 'error',
      );
      captureAt(f);
      const confirm = webhook(f).then(
        (r) => (r as { status: string }).status,
        () => 'error',
      );
      const [c, w] = await Promise.all([cancel, confirm]);
      const b = await bookingOf(f.bookingId);
      const lateCaptures = await db!.lateCapture.count({ where: { bookingId: f.bookingId } });
      if (b.status === 'CONFIRMED') {
        expect(c).not.toBe('cancelled');
        expect(lateCaptures).toBe(0);
        expect(await db!.ticket.count({ where: { bookingId: f.bookingId } })).toBe(1);
      } else {
        expect(b.status).toBe('CANCELLED');
        expect(c).toBe('cancelled');
        expect(w).toBe('captured_on_unpayable_booking');
        expect(lateCaptures).toBe(1);
        expect(await db!.ticket.count({ where: { bookingId: f.bookingId } })).toBe(0);
        const before = fake.refundCalls.length;
        await refundThrough(f.bookingId, f.payId);
        await resolverRun.run(inMinutes(30), 1000);
        expect(fake.refundCalls.length - before).toBe(1);
      }
      // Stock is never double counted: held back to zero either way.
      expect(await heldOf(f.ticketTypeId)).toBe(0);
    }
  });
});
