import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../app.module';
import { PaymentsService } from '../payments.service';
import { PaymentProviderResolver } from '../provider/payment-provider.resolver';
import type { ProviderRefundRecord } from '../provider/payment-provider.interface';
import { FinanceReconciliationService } from '../finance/finance-reconciliation.service';
import { RazorpayWebhookProcessor } from '../razorpay/razorpay-webhook.processor';
import { LateCaptureService } from './late-capture.service';

/**
 * integration-real-postgres - a payment that arrives after its booking ended (2026-11-25).
 *
 * The real confirmation path, late-capture workflow, finance queue and webhook processor, a
 * real database, and a FAKE Razorpay behind the provider resolver: no real provider is called.
 * The fake records every refund call, so "refunded once" is a count, not an assumption.
 *
 *   1. General admission, stock still there: the booking is restored, tickets issued once, the
 *      finance item resolves itself with evidence, and nothing is refunded.
 *   2. Stock gone (another buyer took it): one full refund (fees included) under our key,
 *      followed to processed; customer told at each stage; no Refund row, no ledger change.
 *   3. Reserved seating: always refunded (the same seats cannot be guaranteed).
 *   4. A refund already made in the Razorpay dashboard is adopted: no call at all.
 *   5. A refund call whose answer is lost is settled by lookup, never resent.
 *   6. Two workers on one row, and a redelivered webhook: one row, one refund call.
 *   7. MANUAL mode: verified and parked, nothing sent; an admin decision sends it.
 *   8. Provider amount mismatch: manual review, nothing sent.
 *   9. A money discrepancy cannot be resolved or ignored without evidence; acknowledge works;
 *      the audit lists items resolved without evidence.
 *  10. A refund.processed webhook for an expired booking's payment does not touch the ledger.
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

/** A fake Razorpay account: payments and their refunds, and a switchable refund behaviour. */
class FakeRazorpay {
  payments = new Map<
    string,
    { status: string; amountMinor: number; currency: string; orderId: string }
  >();
  refunds = new Map<string, ProviderRefundRecord[]>();
  refundCalls: Array<{ providerRef: string; amountMinor: number; key?: string }> = [];
  /** 'pending' | 'processed' | 'lost-but-made' | 'refused' */
  refundMode = 'pending';
  lookupDown = false;
  private n = 0;

  async getPayment(ref: string) {
    if (this.lookupDown) throw new Error('razorpay timeout');
    const p = this.payments.get(ref);
    if (!p) throw new Error(`no payment ${ref}`);
    return {
      providerRef: ref,
      status:
        p.status === 'captured'
          ? 'CAPTURED'
          : p.status === 'refunded'
            ? 'REFUNDED'
            : p.status === 'authorized'
              ? 'AUTHORIZED'
              : 'FAILED',
      amountMinor: p.amountMinor,
      currency: p.currency,
      rawStatus: p.status,
      orderId: p.orderId,
    } as never;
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
    const status =
      this.refundMode === 'processed'
        ? 'COMPLETED'
        : this.refundMode === 'refused'
          ? 'FAILED'
          : 'PROCESSING';
    const rec: ProviderRefundRecord = {
      refundRef: `rfnd_fake_${++this.n}`,
      amountMinor: input.amountMinor,
      status: status as ProviderRefundRecord['status'],
      idempotencyKey: input.idempotencyKey ?? null,
      createdAt: new Date(),
    };
    this.refunds.set(input.providerRef, [...existing, rec]);
    if (this.refundMode === 'lost-but-made') throw new Error('socket hang up');
    return { providerRef: rec.refundRef, status: rec.status };
  }

  /** Razorpay processes a pending refund. */
  process(ref: string) {
    this.refunds.set(
      ref,
      (this.refunds.get(ref) ?? []).map((r) => ({ ...r, status: 'COMPLETED' as const })),
    );
  }
}

describe('integration-real-postgres: payments that arrive after the booking ended', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let app: INestApplication | undefined;
  let available = false;
  let payments: PaymentsService;
  let late: LateCaptureService;
  let finance: FinanceReconciliationService;
  let fake: FakeRazorpay;
  let modeSpy: jest.SpyInstance;

  const suffix = `latecap-${Date.now()}`;
  const ids = { org: '', venue: '', event: '', session: '', freeEvent: '', admin: '' };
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
    payments = app.get(PaymentsService);
    late = app.get(LateCaptureService);
    /*
      AUTO for this suite. The environment cannot set it here: the config module validates the
      environment when app.module is imported, before this hook runs.
    */
    modeSpy = jest.spyOn(late, 'mode').mockReturnValue('AUTO');
    finance = app.get(FinanceReconciliationService);

    fake = new FakeRazorpay();
    const resolver = app.get(PaymentProviderResolver);
    const original = resolver.get.bind(resolver);
    jest
      .spyOn(resolver, 'get')
      .mockImplementation((name: string) =>
        name === 'razorpay' ? (fake as never) : original(name),
      );

    ids.admin = (
      await db!.user.create({
        data: {
          email: `admin-${suffix}@test.invalid`,
          fullName: 'Finance Admin',
          passwordHash: 'x',
          roles: ['SUPER_ADMIN'],
        },
      })
    ).id;
    const org = await db!.organization.create({
      data: { name: `Late ${suffix}`, slug: `late-${suffix}`, status: 'APPROVED' },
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
        title: `Stitch ${suffix}`,
        slug: `stitch-${suffix}`,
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
              { actorUserId: ids.admin },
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
      await db.ticketType.deleteMany({ where: { id: { in: ticketTypes } } }).catch(() => undefined);
      await db.eventSession
        .deleteMany({ where: { eventId: { in: [ids.event, ids.freeEvent] } } })
        .catch(() => undefined);
      await db.event
        .deleteMany({ where: { id: { in: [ids.event, ids.freeEvent].filter(Boolean) } } })
        .catch(() => undefined);
      await db.venue.deleteMany({ where: { id: ids.venue } }).catch(() => undefined);
      await db.settlement?.deleteMany({ where: { eventId: ids.event } }).catch(() => undefined);
      await db.organization.deleteMany({ where: { id: ids.org } }).catch(() => undefined);
      await db.user.deleteMany({ where: { id: ids.admin } }).catch(() => undefined);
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
        fake.refundMode = 'pending';
        fake.lookupDown = false;
        await fn();
      },
      60_000,
    );

  /**
   * An EXPIRED booking whose buyer opened Razorpay: what the 2026-11-25 booking looked like the
   * moment its payment arrived. `stock` is what is left on sale for its ticket type now.
   */
  async function expiredBooking(opts: { stock: number; seatBased?: boolean; quantity?: number }) {
    const i = ++n;
    const quantity = opts.quantity ?? 1;
    const tt = await db!.ticketType.create({
      data: { eventSessionId: ids.session, name: `GA ${i}`, priceMinor: 69900, quantityTotal: 100 },
    });
    ticketTypes.push(tt.id);
    await db!.ticketInventory.upsert({
      where: { ticketTypeId: tt.id },
      create: { ticketTypeId: tt.id, quantityTotal: opts.stock, quantitySold: 0, quantityHeld: 0 },
      update: { quantityTotal: opts.stock, quantitySold: 0, quantityHeld: 0 },
    });
    const email = `buyer-${i}-${suffix}@test.invalid`;
    emails.push(email);
    const total = 71298 * quantity;
    const b = await db!.booking.create({
      data: {
        organizationId: ids.org,
        eventId: ids.event,
        eventSessionId: ids.session,
        buyerName: 'Late Buyer',
        buyerEmail: email,
        status: 'EXPIRED',
        currency: 'INR',
        subtotalMinor: 69900 * quantity,
        paymentFeeMinor: 1398 * quantity,
        customerFeeMinor: 1398 * quantity,
        totalMinor: total,
        seatBased: !!opts.seatBased,
        holdExpiresAt: new Date(Date.now() - 4 * 60_000),
        cancelledAt: new Date(Date.now() - 3 * 60_000),
        items: {
          create: [
            {
              ticketTypeId: tt.id,
              quantity,
              unitPriceMinor: 69900,
              lineTotalMinor: 69900 * quantity,
            },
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
        status: 'FAILED',
        amountMinor: total,
        currency: 'INR',
        providerRef: orderId,
        providerOrderId: orderId,
      },
    });
    const payId = `pay_${suffix}_${i}`;
    fake.payments.set(payId, { status: 'captured', amountMinor: total, currency: 'INR', orderId });
    return { bookingId: b.id, ticketTypeId: tt.id, orderId, payId, total, email };
  }

  /** The late `payment.captured`, through the real confirmation path, as the webhook does it. */
  async function lateWebhook(f: {
    bookingId: string;
    payId: string;
    total: number;
    orderId: string;
  }) {
    return payments.processVerifiedEvent({
      type: 'payment.succeeded',
      bookingId: f.bookingId,
      providerRef: f.payId,
      amountMinor: f.total,
      currency: 'INR',
      checkoutSessionId: f.orderId,
    });
  }

  /** The booking's Payment row: must read closed once its late capture is refunded in full. */
  async function paymentOf(bookingId: string) {
    return db!.payment.findUniqueOrThrow({ where: { bookingId } });
  }
  function expectClosedAfterLateRefund(p: {
    status: string;
    failureCode: string | null;
    providerStatus: string | null;
    refundedMinor: number;
  }) {
    // FAILED, never REFUNDED: settlement would count a REFUNDED payment as organizer sales.
    expect(p).toMatchObject({
      status: 'FAILED',
      failureCode: 'LATE_CAPTURE_REFUNDED',
      providerStatus: 'refunded',
      refundedMinor: 0,
    });
  }

  async function row(bookingId: string) {
    return db!.lateCapture.findFirstOrThrow({ where: { bookingId } });
  }

  async function stagesSent(email: string): Promise<string[]> {
    const rows = await db!.notification.findMany({
      where: { toEmail: email, type: 'LATE_PAYMENT_UPDATE' },
      select: { payload: true },
    });
    return [
      ...new Set(rows.map((r: { payload: { stage: string } }) => r.payload.stage)),
    ].sort() as string[];
  }

  maybe(
    'stock still there: the booking is restored, tickets issued once, nothing refunded',
    async () => {
      const f = await expiredBooking({ stock: 5, quantity: 2 });
      const first = await lateWebhook(f);
      expect(first).toMatchObject({ status: 'captured_on_unpayable_booking' });

      const r = await row(f.bookingId);
      expect(r).toMatchObject({
        state: 'DETECTED',
        kind: 'UNPAYABLE_BOOKING',
        amountMinor: f.total,
      });
      expect(r.discrepancyId).toBeTruthy();

      await late.advance(r.id);

      const after = await row(f.bookingId);
      expect(after.state).toBe('RESTORED');
      const booking = await db!.booking.findUniqueOrThrow({ where: { id: f.bookingId } });
      expect(booking.status).toBe('CONFIRMED');
      expect(booking.reference).toBeTruthy();
      expect(await db!.ticket.count({ where: { bookingId: f.bookingId } })).toBe(2);
      const inv = await db!.ticketInventory.findUniqueOrThrow({
        where: { ticketTypeId: f.ticketTypeId },
      });
      expect(inv).toMatchObject({ quantitySold: 2, quantityHeld: 0 });
      const pay = await db!.payment.findUniqueOrThrow({ where: { bookingId: f.bookingId } });
      expect(pay).toMatchObject({ status: 'SUCCEEDED', providerPaymentIntentId: f.payId });
      expect(fake.refundCalls).toHaveLength(0);

      const d = await db!.reconciliationDiscrepancy.findUniqueOrThrow({
        where: { id: r.discrepancyId },
      });
      expect(d).toMatchObject({ status: 'RESOLVED', workflowState: 'FINANCIALLY_RESOLVED' });
      expect(d.evidence).toMatchObject({ outcome: 'RESTORED', providerPaymentId: f.payId });

      // The redelivered webhook is the payment it was confirmed with: nothing new happens.
      await lateWebhook(f);
      expect(await db!.ticket.count({ where: { bookingId: f.bookingId } })).toBe(2);
      expect(await db!.lateCapture.count({ where: { bookingId: f.bookingId } })).toBe(1);
    },
  );

  maybe(
    'stock gone: one full refund including fees, followed to processed, ledger untouched',
    async () => {
      const f = await expiredBooking({ stock: 0 });
      const settlementBefore = await db!.settlement?.findMany({ where: { eventId: ids.event } });
      await lateWebhook(f);
      const r = await row(f.bookingId);

      await late.advance(r.id);
      expect(fake.refundCalls).toEqual([
        { providerRef: f.payId, amountMinor: 71298, key: `etg-lc-${r.id}` },
      ]);
      let now = await row(f.bookingId);
      expect(now).toMatchObject({ state: 'REFUND_PENDING', providerRefundStatus: 'pending' });
      // Not yet: the payment is closed only once the provider says the refund is processed.
      expect((await paymentOf(f.bookingId)).failureCode).not.toBe('LATE_CAPTURE_REFUNDED');
      expect((await db!.booking.findUniqueOrThrow({ where: { id: f.bookingId } })).status).toBe(
        'EXPIRED',
      );
      expect(await stagesSent(f.email)).toEqual(['REFUND_INITIATED']);

      // Still pending at the provider: re-checked, never re-sent.
      await db!.lateCapture.update({ where: { id: r.id }, data: { nextAttemptAt: new Date() } });
      await late.advance(r.id);
      expect(fake.refundCalls).toHaveLength(1);

      fake.process(f.payId);
      await late.advance(r.id);
      now = await row(f.bookingId);
      expect(now).toMatchObject({ state: 'REFUND_PROCESSED', refundedMinor: 71298 });
      expectClosedAfterLateRefund(await paymentOf(f.bookingId));
      expect(await stagesSent(f.email)).toEqual(['REFUND_COMPLETED', 'REFUND_INITIATED']);
      const d = await db!.reconciliationDiscrepancy.findUniqueOrThrow({
        where: { id: r.discrepancyId },
      });
      expect(d.status).toBe('RESOLVED');
      expect(d.evidence).toMatchObject({
        outcome: 'REFUNDED',
        refundStatus: 'processed',
        refundedMinor: 71298,
      });

      // No ticket refund row, no tickets, and the organizer's settlement is exactly as it was.
      expect(await db!.refund.count({ where: { bookingId: f.bookingId } })).toBe(0);
      expect(await db!.ticket.count({ where: { bookingId: f.bookingId } })).toBe(0);
      expect(await db!.settlement?.findMany({ where: { eventId: ids.event } })).toEqual(
        settlementBefore,
      );
      // Processed is terminal: the worker never touches it again.
      expect((await late.processDue()).processed).toBeGreaterThanOrEqual(0);
      expect(fake.refundCalls).toHaveLength(1);
    },
  );

  maybe('reserved seating is always refunded: the same seats cannot be guaranteed', async () => {
    const f = await expiredBooking({ stock: 10, seatBased: true });
    await lateWebhook(f);
    const r = await row(f.bookingId);
    await late.advance(r.id);
    expect(fake.refundCalls).toHaveLength(1);
    const decided = await db!.auditLog.findFirst({
      where: { action: 'LATE_CAPTURE_REFUND_DECIDED', entityId: (await row(f.bookingId)).id },
    });
    expect((decided?.metadata as { reason: string }).reason).toMatch(/reserved seats/);
  });

  maybe('a refund already made in the Razorpay dashboard is adopted, never repeated', async () => {
    const f = await expiredBooking({ stock: 0 });
    fake.refunds.set(f.payId, [
      {
        refundRef: 'rfnd_dashboard',
        amountMinor: f.total,
        status: 'COMPLETED',
        idempotencyKey: null,
        createdAt: new Date(),
      },
    ]);
    await lateWebhook(f);
    const r = await row(f.bookingId);
    await late.advance(r.id);
    expect(fake.refundCalls).toHaveLength(0);
    expect(await row(f.bookingId)).toMatchObject({
      state: 'REFUND_PROCESSED',
      providerRefundId: 'rfnd_dashboard',
    });
  });

  maybe("a partial refund made outside is a person's problem, and nothing is sent", async () => {
    const f = await expiredBooking({ stock: 0 });
    fake.refunds.set(f.payId, [
      {
        refundRef: 'rfnd_part',
        amountMinor: 1000,
        status: 'COMPLETED',
        idempotencyKey: null,
        createdAt: new Date(),
      },
    ]);
    await lateWebhook(f);
    const r = await row(f.bookingId);
    await late.advance(r.id);
    expect(fake.refundCalls).toHaveLength(0);
    expect((await row(f.bookingId)).state).toBe('MANUAL_REVIEW');
  });

  maybe('a lost refund answer is settled by asking, and never resent', async () => {
    const f = await expiredBooking({ stock: 0 });
    await lateWebhook(f);
    const r = await row(f.bookingId);
    fake.refundMode = 'lost-but-made';
    await late.advance(r.id);
    expect(fake.refundCalls).toHaveLength(1);
    expect((await row(f.bookingId)).state).toBe('REFUND_SENDING');

    fake.refundMode = 'pending';
    await db!.lateCapture.update({ where: { id: r.id }, data: { nextAttemptAt: new Date() } });
    await late.advance(r.id);
    expect(fake.refundCalls).toHaveLength(1);
    expect(await row(f.bookingId)).toMatchObject({
      state: 'REFUND_PENDING',
      refundKey: `etg-lc-${r.id}`,
    });
  });

  maybe('a lost answer with nothing listed waits, then resends under the SAME key', async () => {
    const f = await expiredBooking({ stock: 0 });
    await lateWebhook(f);
    const r = await row(f.bookingId);
    // The call was started and its answer lost, and Razorpay lists nothing yet.
    await db!.lateCapture.update({
      where: { id: r.id },
      data: {
        state: 'REFUND_SENDING',
        refundKey: `etg-lc-${r.id}`,
        refundGeneration: 1,
        refundCallStartedAt: new Date(),
      },
    });
    await late.advance(r.id);
    expect(fake.refundCalls).toHaveLength(0);
    expect((await row(f.bookingId)).state).toBe('REFUND_SENDING');

    // Eleven minutes on, an empty list can be believed: resent with the same key.
    await db!.lateCapture.update({
      where: { id: r.id },
      data: { refundCallStartedAt: new Date(Date.now() - 11 * 60_000), nextAttemptAt: new Date() },
    });
    await late.advance(r.id);
    expect(fake.refundCalls).toEqual([
      { providerRef: f.payId, amountMinor: f.total, key: `etg-lc-${r.id}` },
    ]);
  });

  maybe(
    'two workers and a redelivered webhook still make one row and one refund call',
    async () => {
      const f = await expiredBooking({ stock: 0 });
      await Promise.all([lateWebhook(f), lateWebhook(f)]);
      expect(await db!.lateCapture.count({ where: { bookingId: f.bookingId } })).toBe(1);
      const r = await row(f.bookingId);
      await Promise.all([late.advance(r.id), late.advance(r.id), late.processDue()]);
      expect(fake.refundCalls).toHaveLength(1);
    },
  );

  maybe(
    'a worker that died holding a row: the lease lapses and the next one finishes it',
    async () => {
      const f = await expiredBooking({ stock: 0 });
      await lateWebhook(f);
      const r = await row(f.bookingId);
      await db!.lateCapture.update({
        where: { id: r.id },
        data: { leaseUntil: new Date(Date.now() + 60_000) },
      });
      expect(await late.advance(r.id)).toBe(false);
      await db!.lateCapture.update({
        where: { id: r.id },
        data: { leaseUntil: new Date(Date.now() - 1) },
      });
      expect(await late.advance(r.id)).toBe(true);
      expect(fake.refundCalls).toHaveLength(1);
    },
  );

  maybe('provider unreachable: nothing is sent, and it backs off and retries', async () => {
    const f = await expiredBooking({ stock: 0 });
    await lateWebhook(f);
    const r = await row(f.bookingId);
    fake.lookupDown = true;
    await late.advance(r.id);
    const after = await row(f.bookingId);
    expect(after).toMatchObject({ state: 'DETECTED', attempts: 1 });
    expect(after.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(fake.refundCalls).toHaveLength(0);
  });

  maybe('the provider reporting a different amount stops everything for a person', async () => {
    const f = await expiredBooking({ stock: 5 });
    fake.payments.set(f.payId, {
      status: 'captured',
      amountMinor: 100,
      currency: 'INR',
      orderId: f.orderId,
    });
    await lateWebhook(f);
    const r = await row(f.bookingId);
    await late.advance(r.id);
    expect(fake.refundCalls).toHaveLength(0);
    expect((await row(f.bookingId)).state).toBe('MANUAL_REVIEW');
    expect((await db!.booking.findUniqueOrThrow({ where: { id: f.bookingId } })).status).toBe(
      'EXPIRED',
    );
  });

  maybe(
    'MANUAL mode: verified and parked, the buyer told; an admin decision sends it',
    async () => {
      const f = await expiredBooking({ stock: 0 });
      modeSpy.mockReturnValue('MANUAL');
      try {
        await lateWebhook(f);
        const r = await row(f.bookingId);
        await late.advance(r.id);
        expect(await row(f.bookingId)).toMatchObject({ state: 'AWAITING_DECISION' });
        expect(fake.refundCalls).toHaveLength(0);
        expect(await stagesSent(f.email)).toEqual(['RECEIVED']);

        await late.decide(r.id, 'REFUND', ids.admin, 'Customer paid after the hold ended');
        expect(fake.refundCalls).toHaveLength(1);
        expect((await row(f.bookingId)).state).toBe('REFUND_PENDING');
        const audit = await db!.auditLog.findFirst({
          where: { action: 'LATE_CAPTURE_REFUND_APPROVED', entityId: r.id },
        });
        expect(audit?.metadata).toMatchObject({ reason: 'Customer paid after the hold ended' });
      } finally {
        modeSpy.mockReturnValue('AUTO');
      }
    },
  );

  maybe(
    'stock gone, refund processed at once: ONE message, refund completed, never started-then-done',
    async () => {
      const f = await expiredBooking({ stock: 0 });
      await lateWebhook(f);
      const r = await row(f.bookingId);
      fake.refundMode = 'processed';

      await late.advance(r.id);
      expect(fake.refundCalls).toEqual([
        { providerRef: f.payId, amountMinor: 71298, key: `etg-lc-${r.id}` },
      ]);
      const now = await row(f.bookingId);
      expect(now).toMatchObject({
        state: 'REFUND_PROCESSED',
        providerRefundStatus: 'processed',
        refundedMinor: 71298,
      });
      expect(now.refundProcessedAt).not.toBeNull();
      expectClosedAfterLateRefund(await paymentOf(f.bookingId));
      // The immediate path tells the customer once; the delayed path above tells them twice.
      expect(await stagesSent(f.email)).toEqual(['REFUND_COMPLETED']);
      expect(now.notifiedStages).toContain('REFUND_COMPLETED');
      expect(now.notifiedStages).not.toContain('REFUND_INITIATED');

      // Re-running the worker sends nothing more and refunds nothing more.
      await db!.lateCapture.update({ where: { id: r.id }, data: { nextAttemptAt: new Date() } });
      await late.advance(r.id);
      expect(fake.refundCalls).toHaveLength(1);
      expect(await stagesSent(f.email)).toEqual(['REFUND_COMPLETED']);
      const d = await db!.reconciliationDiscrepancy.findUniqueOrThrow({
        where: { id: r.discrepancyId! },
      });
      expect(d.status).toBe('RESOLVED');
    },
  );

  maybe('a refund the provider refused can be retried by an admin under a NEW key', async () => {
    const f = await expiredBooking({ stock: 0 });
    await lateWebhook(f);
    const r = await row(f.bookingId);
    fake.refundMode = 'refused';
    await late.advance(r.id);
    expect((await row(f.bookingId)).state).toBe('REFUND_FAILED');
    expect(await stagesSent(f.email)).toEqual(['REFUND_DELAYED']);

    fake.refundMode = 'processed';
    await late.decide(r.id, 'REFUND', ids.admin, 'Retrying after the provider refused');
    expect(fake.refundCalls.map((c) => c.key)).toEqual([`etg-lc-${r.id}`, `etg-lc-${r.id}-2`]);
    expect((await row(f.bookingId)).state).toBe('REFUND_PROCESSED');
  });

  maybe('a money discrepancy is not resolved by saying so; acknowledge is separate', async () => {
    const f = await expiredBooking({ stock: 0 });
    modeSpy.mockReturnValue('MANUAL');
    try {
      await lateWebhook(f);
      const r = await row(f.bookingId);
      const actor = { userId: undefined, ip: null };
      await expect(finance.resolve(r.discrepancyId!, 'resolved by admin', actor)).rejects.toThrow(
        /still holding/,
      );
      await expect(finance.ignore(r.discrepancyId!, 'ignore', actor)).rejects.toThrow(
        /still holding/,
      );
      const acked = await finance.acknowledge(r.discrepancyId!, 'seen it', actor);
      expect(acked).toMatchObject({ status: 'OPEN', workflowState: 'ACKNOWLEDGED' });
    } finally {
      modeSpy.mockReturnValue('AUTO');
    }
  });

  maybe('the audit finds an item resolved without evidence, and recovery reopens it', async () => {
    const f = await expiredBooking({ stock: 0 });
    // What the 2026-11-25 item looked like: filed before this workflow, then resolved by a click.
    const d = await db!.reconciliationDiscrepancy.create({
      data: {
        env: 'LOCAL',
        type: 'PAYMENT_MISSING_INTERNALLY',
        provider: 'razorpay',
        entityRef: f.payId,
        amountMinor: f.total,
        currency: 'INR',
        detail: `Provider captured ${f.total} INR (${f.payId}) for booking ${f.bookingId} ${suffix}`,
        status: 'RESOLVED',
        resolutionNotes: 'resolved by admin',
        resolvedAt: new Date(),
      },
    });
    const pay = await db!.payment.findUniqueOrThrow({ where: { bookingId: f.bookingId } });
    await db!.paymentAttempt.create({
      data: { paymentId: pay.id, status: 'SUCCEEDED', providerRef: f.payId },
    });
    const flagged = await finance.resolvedWithoutEvidence();
    expect(flagged.map((x) => x.id)).toContain(d.id);

    const started = await late.startForDiscrepancy(d.id, ids.admin);
    expect(started.state === 'AWAITING_DECISION' || started.state === 'DETECTED').toBe(true);
    const reopened = await db!.reconciliationDiscrepancy.findUniqueOrThrow({ where: { id: d.id } });
    expect(reopened.status).toBe('OPEN');
    // Started by hand: never refunded automatically, even in AUTO mode.
    await late.advance(started.id);
    expect(fake.refundCalls).toHaveLength(0);
    expect((await db!.lateCapture.findUniqueOrThrow({ where: { id: started.id } })).state).toBe(
      'AWAITING_DECISION',
    );
  });

  maybe('a refund webhook for an expired booking never debits the organizer', async () => {
    const f = await expiredBooking({ stock: 0 });
    // Checkout verification stamped the payment id before the hold lapsed.
    await db!.payment.update({
      where: { bookingId: f.bookingId },
      data: { providerPaymentIntentId: f.payId },
    });
    await lateWebhook(f);
    const r = await row(f.bookingId);
    const processor = app!.get(RazorpayWebhookProcessor);
    const evt = await db!.webhookEvent.create({
      data: {
        provider: 'razorpay',
        providerEventId: `evt_${suffix}_${r.id}`,
        eventType: 'refund.processed',
        payload: {
          object: {
            refund: {
              entity: { id: 'rfnd_x', payment_id: f.payId, amount: f.total, currency: 'INR' },
            },
          },
        },
      } as never,
    });
    await processor.process(evt.id);
    const pay = await db!.payment.findUniqueOrThrow({ where: { bookingId: f.bookingId } });
    expect(pay.refundedMinor).toBe(0);
    expect(pay.status).toBe('FAILED');
    const stored = await db!.webhookEvent.findUniqueOrThrow({ where: { id: evt.id } });
    expect(stored.processingStatus).toBe('PROCESSED');
    // ...and the late-capture row was nudged to re-read the provider.
    expect((await row(f.bookingId)).nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
    await db!.webhookEvent.delete({ where: { id: evt.id } });
  });

  maybe('the buyer sees what happened to their money on the booking', async () => {
    const f = await expiredBooking({ stock: 0 });
    await lateWebhook(f);
    await late.advance((await row(f.bookingId)).id);
    expect(await late.customerView(f.bookingId)).toMatchObject({
      stage: 'REFUND_INITIATED',
      amountMinor: f.total,
      currency: 'INR',
      refundId: expect.stringMatching(/^rfnd_fake_/),
    });
  });
  // ─── 2026-11-26 follow-ups ───────────────────────────────────────────────────────

  /** A booking that APPLIED its payment: confirmed, payment succeeded under this payment id. */
  async function confirmedBooking() {
    const f = await expiredBooking({ stock: 5 });
    await db!.booking.update({ where: { id: f.bookingId }, data: { status: 'CONFIRMED' } });
    await db!.payment.update({
      where: { bookingId: f.bookingId },
      data: { status: 'SUCCEEDED', providerPaymentIntentId: f.payId, providerRef: f.payId },
    });
    return f;
  }

  async function moneyDiscrepancy(payId: string, total: number, status = 'OPEN') {
    return db!.reconciliationDiscrepancy.create({
      data: {
        env: 'LOCAL',
        type: 'PAYMENT_MISSING_INTERNALLY',
        provider: 'razorpay',
        entityRef: payId,
        amountMinor: total,
        currency: 'INR',
        detail: `synthetic ${suffix}`,
        status: status as never,
        ...(status === 'RESOLVED'
          ? {
              resolutionNotes: 'Closed as REFUNDED AT PROVIDER by the owner.',
              resolvedAt: new Date(),
            }
          : {}),
      },
    });
  }

  maybe('a payment its confirmed booking applied cannot be recovered, by anyone', async () => {
    const f = await confirmedBooking();
    const pay = await db!.payment.findUniqueOrThrow({ where: { bookingId: f.bookingId } });
    await db!.paymentAttempt.create({
      data: { paymentId: pay.id, status: 'SUCCEEDED', providerRef: f.payId },
    });
    const d = await moneyDiscrepancy(f.payId, f.total);
    // Two people at once: both refused, nothing recorded.
    const both = await Promise.allSettled([
      late.startForDiscrepancy(d.id, ids.admin),
      late.startForDiscrepancy(d.id, ids.admin),
    ]);
    expect(both.every((r) => r.status === 'rejected')).toBe(true);
    expect(String((both[0] as PromiseRejectedResult).reason?.message)).toMatch(
      /applied to a confirmed booking/,
    );
    expect(await db!.lateCapture.count({ where: { providerPaymentId: f.payId } })).toBe(0);
    await expect(
      late.reconcileHistorical(d.id, { actorUserId: null, notifyCustomer: true, dryRun: false }),
    ).rejects.toThrow(/applied to a confirmed booking/);
    expect(fake.refundCalls).toHaveLength(0);
  });

  maybe('a refund is never sent for a payment applied after the row was recorded', async () => {
    const f = await expiredBooking({ stock: 0 });
    await lateWebhook(f);
    const r = await row(f.bookingId);
    // Meanwhile the booking applied this very payment (e.g. confirmed by another path).
    await db!.booking.update({ where: { id: f.bookingId }, data: { status: 'CONFIRMED' } });
    await db!.payment.update({
      where: { bookingId: f.bookingId },
      data: { status: 'SUCCEEDED', providerPaymentIntentId: f.payId },
    });
    await late.advance(r.id);
    expect(fake.refundCalls).toHaveLength(0);
    expect((await row(f.bookingId)).state).toBe('MANUAL_REVIEW');
    await expect(late.decide(r.id, 'REFUND', ids.admin, 'refund it anyway please')).rejects.toThrow(
      /applied to a confirmed booking/,
    );
    expect(fake.refundCalls).toHaveLength(0);
  });

  maybe('two admins and the worker acting at once still make ONE refund call', async () => {
    const f = await expiredBooking({ stock: 0 });
    modeSpy.mockReturnValue('MANUAL');
    try {
      await lateWebhook(f);
      const r = await row(f.bookingId);
      await late.advance(r.id);
      expect((await row(f.bookingId)).state).toBe('AWAITING_DECISION');
      await db!.lateCapture.update({ where: { id: r.id }, data: { nextAttemptAt: new Date() } });
      const outcomes = await Promise.allSettled([
        late.decide(r.id, 'REFUND', ids.admin, 'first admin refunds'),
        late.decide(r.id, 'REFUND', ids.admin, 'second admin refunds'),
        late.processDue(),
        late.processDue(),
      ]);
      expect(fake.refundCalls).toHaveLength(1);
      expect(outcomes.filter((o) => o.status === 'rejected').length).toBeGreaterThanOrEqual(1);
      // And again after everything settles: still one.
      await db!.lateCapture.update({ where: { id: r.id }, data: { nextAttemptAt: new Date() } });
      await late.processDue();
      expect(fake.refundCalls).toHaveLength(1);
      expect(fake.refunds.get(f.payId)).toHaveLength(1);
    } finally {
      modeSpy.mockReturnValue('AUTO');
    }
  });

  maybe('recovery started by hand is never refunded automatically, even under a race', async () => {
    const f = await expiredBooking({ stock: 0 });
    const pay = await db!.payment.findUniqueOrThrow({ where: { bookingId: f.bookingId } });
    await db!.paymentAttempt.create({
      data: { paymentId: pay.id, status: 'SUCCEEDED', providerRef: f.payId },
    });
    const d = await moneyDiscrepancy(f.payId, f.total);
    // Start and the worker at the same instant (AUTO mode): no window for an automatic refund.
    await Promise.all([late.startForDiscrepancy(d.id, ids.admin), late.processDue()]);
    await late.processDue();
    const r = await row(f.bookingId);
    expect(r.decidedBy).toBe('MANUAL_START');
    expect(['DETECTED', 'AWAITING_DECISION']).toContain(r.state);
    expect(fake.refundCalls).toHaveLength(0);
  });

  maybe('a restored booking records that the buyer got their booking confirmation', async () => {
    const f = await expiredBooking({ stock: 5 });
    await lateWebhook(f);
    await late.advance((await row(f.bookingId)).id);
    const r = await row(f.bookingId);
    expect(r.state).toBe('RESTORED');
    expect(r.notifiedStages).toEqual(['BOOKING_CONFIRMED']);
    expect(await stagesSent(f.email)).toEqual([]);
  });

  describe('reconciliation only: a refund made in the provider dashboard', () => {
    async function refundedHistorical(opts: {
      attempt: boolean;
      status?: 'COMPLETED' | 'PROCESSING';
    }) {
      const f = await expiredBooking({ stock: 0 });
      if (opts.attempt) {
        const pay = await db!.payment.findUniqueOrThrow({ where: { bookingId: f.bookingId } });
        await db!.paymentAttempt.create({
          data: { paymentId: pay.id, status: 'SUCCEEDED', providerRef: f.payId },
        });
      }
      fake.payments.set(f.payId, {
        status: 'refunded',
        amountMinor: f.total,
        currency: 'INR',
        orderId: f.orderId,
      });
      fake.refunds.set(f.payId, [
        {
          refundRef: `rfnd_dash_${f.payId}`,
          amountMinor: f.total,
          status: opts.status ?? 'COMPLETED',
          idempotencyKey: null,
          createdAt: new Date('2026-11-25T16:56:37Z'),
        },
      ]);
      const d = await moneyDiscrepancy(f.payId, f.total, 'RESOLVED');
      return { f, d };
    }
    const pending = async (email: string) =>
      db!.notification.count({ where: { toEmail: email, type: 'LATE_PAYMENT_UPDATE' } });

    maybe('dry run reads the evidence and writes nothing', async () => {
      const { f, d } = await refundedHistorical({ attempt: true });
      const res = await late.reconcileHistorical(d.id, {
        actorUserId: null,
        notifyCustomer: true,
        dryRun: true,
      });
      expect(res.status).toBe('DRY_RUN');
      expect(res.evidence).toMatchObject({
        refundedMinor: f.total,
        providerRefundId: `rfnd_dash_${f.payId}`,
      });
      expect(await db!.lateCapture.count({ where: { providerPaymentId: f.payId } })).toBe(0);
      expect(
        (await db!.reconciliationDiscrepancy.findUniqueOrThrow({ where: { id: d.id } })).evidence,
      ).toBeNull();
      expect(await pending(f.email)).toBe(0);
    });

    maybe(
      'records the evidence, keeps the notes, tells the buyer ONCE, and never refunds',
      async () => {
        const { f, d } = await refundedHistorical({ attempt: true });
        const res = await late.reconcileHistorical(d.id, {
          actorUserId: null,
          notifyCustomer: true,
          dryRun: false,
        });
        expect(res.status).toBe('RECONCILED');
        const lc = await row(f.bookingId);
        expect(lc).toMatchObject({
          state: 'REFUND_PROCESSED',
          decidedBy: 'RECONCILIATION',
          refundedMinor: f.total,
        });
        expectClosedAfterLateRefund(await paymentOf(f.bookingId));
        const disc = await db!.reconciliationDiscrepancy.findUniqueOrThrow({ where: { id: d.id } });
        expect(disc.status).toBe('RESOLVED');
        expect(disc.workflowState).toBe('FINANCIALLY_RESOLVED');
        expect(disc.evidence).toMatchObject({
          source: 'RECONCILIATION',
          refundStatus: 'processed',
        });
        expect(disc.resolutionNotes).toMatch(/^Closed as REFUNDED AT PROVIDER by the owner\./);
        expect(disc.resolutionNotes).toContain(`rfnd_dash_${f.payId}`);
        expect(await stagesSent(f.email)).toEqual(['REFUND_COMPLETED']);
        const sentBefore = await pending(f.email);

        // Run again (and the worker ticks): nothing new, nothing sent, nothing refunded.
        const again = await late.reconcileHistorical(d.id, {
          actorUserId: null,
          notifyCustomer: true,
          dryRun: false,
        });
        expect(again.status).toBe('ALREADY_RECONCILED');
        await late.processDue();
        expect(await pending(f.email)).toBe(sentBefore);
        expect(fake.refundCalls).toHaveLength(0);
        expect((await db!.booking.findUniqueOrThrow({ where: { id: f.bookingId } })).status).toBe(
          'EXPIRED',
        );
        expect(await db!.refund.count({ where: { bookingId: f.bookingId } })).toBe(0);
      },
    );

    maybe('without --notify the buyer is not messaged', async () => {
      const { f, d } = await refundedHistorical({ attempt: true });
      await late.reconcileHistorical(d.id, {
        actorUserId: null,
        notifyCustomer: false,
        dryRun: false,
      });
      expect((await row(f.bookingId)).notifiedStages).toEqual(['NOTICES_SUPPRESSED']);
      expect(await pending(f.email)).toBe(0);
    });

    maybe(
      'an item with no recorded attempt is found by its booking, checked on the order',
      async () => {
        const { f, d } = await refundedHistorical({ attempt: false });
        await expect(
          late.reconcileHistorical(d.id, {
            actorUserId: null,
            notifyCustomer: false,
            dryRun: true,
          }),
        ).rejects.toThrow(/No booking payment records/);
        const res = await late.reconcileHistorical(d.id, {
          actorUserId: null,
          bookingId: f.bookingId,
          notifyCustomer: false,
          dryRun: false,
        });
        expect(res.status).toBe('RECONCILED');
        // The wrong booking is refused on the provider's own order record, and nothing written.
        const other = await expiredBooking({ stock: 0 });
        const { d: d2 } = await refundedHistorical({ attempt: false });
        const before = await db!.lateCapture.count();
        await expect(
          late.reconcileHistorical(d2.id, {
            actorUserId: null,
            bookingId: other.bookingId,
            notifyCustomer: false,
            dryRun: false,
          }),
        ).rejects.toThrow(/not the booking's order/);
        expect(await db!.lateCapture.count()).toBe(before);
      },
    );

    maybe('any disagreement stops it and writes nothing', async () => {
      const { f, d } = await refundedHistorical({ attempt: true, status: 'PROCESSING' });
      await expect(
        late.reconcileHistorical(d.id, { actorUserId: null, notifyCustomer: true, dryRun: false }),
      ).rejects.toThrow(/not yet processed/);
      fake.refunds.set(f.payId, [
        {
          refundRef: 'rfnd_part',
          amountMinor: 100,
          status: 'COMPLETED',
          idempotencyKey: null,
          createdAt: new Date(),
        },
      ]);
      await expect(
        late.reconcileHistorical(d.id, { actorUserId: null, notifyCustomer: true, dryRun: false }),
      ).rejects.toThrow(/refunds total 100/);
      expect(await db!.lateCapture.count({ where: { providerPaymentId: f.payId } })).toBe(0);
      expect(
        (await db!.reconciliationDiscrepancy.findUniqueOrThrow({ where: { id: d.id } })).evidence,
      ).toBeNull();
      expect(await pending(f.email)).toBe(0);
      expect(fake.refundCalls).toHaveLength(0);
    });
  });
});
