import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../app.module';
import { EventsService } from '../../events/events.service';
import { loadDatabaseUrl } from '../../payouts/payout-scoping.fixture';
import { PaymentsService } from '../payments.service';
import { PaymentOrchestrator } from '../orchestration/payment-orchestrator.service';
import type { ProcessingFeeLookup } from '../provider/payment-provider.interface';
import { ProcessingFeeRecorderService } from './processing-fee-recorder.service';

/**
 * integration-real-postgres - the provider's ACTUAL processing fee is recorded after a payment
 * succeeds, and the cancellation preview never shows the buyer's fee as the provider's.
 *
 * The real AppModule: real confirmation (`PaymentsService.processVerifiedEvent`), the real
 * recorder and the real admin cancel preview, against a real database. Only the provider's fee
 * answer is stubbed (`PaymentOrchestrator.getProcessingFee`), per payment reference.
 *
 * Skips (never fabricates a pass) when no database is reachable.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PrismaClient } = require('@prisma/client');
type Client = InstanceType<typeof PrismaClient>;

describe('integration-real-postgres: actual processing fee', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let app: INestApplication | undefined;
  let available = false;
  let payments: PaymentsService;
  let recorder: ProcessingFeeRecorderService;
  let events: EventsService;

  const suffix = `afee-${Date.now()}`;
  let orgId = '';
  let venueId = '';
  let eventId = '';
  let n = 0;

  /** What the stubbed provider answers, per payment ref; a function runs during the call. */
  const answers = new Map<
    string,
    ProcessingFeeLookup | Error | (() => Promise<ProcessingFeeLookup>)
  >();
  const asked: string[] = [];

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
    recorder = app.get(ProcessingFeeRecorderService);
    events = app.get(EventsService);
    jest
      .spyOn(app.get(PaymentOrchestrator), 'getProcessingFee')
      .mockImplementation(async (ref: string) => {
        asked.push(ref);
        const a = answers.get(ref);
        if (a instanceof Error) throw a;
        if (typeof a === 'function') return a();
        return a ?? { kind: 'NOT_YET', reason: 'not stubbed' };
      });

    orgId = (
      await db!.organization.create({
        data: { name: `Actual Fee ${suffix}`, slug: suffix, status: 'APPROVED' },
      })
    ).id;
    venueId = (
      await db!.venue.create({
        data: { organizationId: orgId, name: 'Hall', city: 'Austin', country: 'United States' },
      })
    ).id;
    eventId = await newEvent();
  }, 180_000);

  afterAll(async () => {
    if (!db || !available) return;
    const mine = { booking: { organizationId: orgId } };
    await db.ticket.deleteMany({ where: mine });
    await db.bookingItem.deleteMany({ where: mine });
    await db.paymentAttempt.deleteMany({ where: { payment: mine } });
    await db.receipt.deleteMany({ where: mine });
    await db.payment.deleteMany({ where: mine });
    await db.booking.deleteMany({ where: { organizationId: orgId } });
    const ev = { eventSession: { event: { organizationId: orgId } } };
    await db.ticketInventory.deleteMany({ where: { ticketType: ev } });
    await db.ticketType.deleteMany({ where: ev });
    await db.eventSession.deleteMany({ where: { event: { organizationId: orgId } } });
    await db.event.deleteMany({ where: { organizationId: orgId } });
    await db.venue.deleteMany({ where: { organizationId: orgId } });
    await db.organization.deleteMany({ where: { id: orgId } });
    await app?.close();
    await db.$disconnect();
  }, 120_000);

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(
      name,
      async () => {
        if (!available) {
          // eslint-disable-next-line no-console
          console.warn('[integration-real-postgres] test skipped - DB unavailable');
          return;
        }
        await fn();
      },
      60_000,
    );

  async function newEvent() {
    n += 1;
    return (
      await db!.event.create({
        data: {
          organizationId: orgId,
          venueId,
          title: `Fee Show ${suffix} ${n}`,
          slug: `fee-show-${suffix}-${n}`,
          category: 'Music',
          status: 'PUBLISHED',
        },
      })
    ).id;
  }

  /** A held booking on a fresh one-seat date, written the way BookingsService.create leaves one. */
  async function hold(opts: {
    provider: 'stripe' | 'razorpay';
    currency: 'USD' | 'INR';
    amountMinor: number;
    event?: string;
    paymentFeeMinor?: number;
  }) {
    n += 1;
    const ev = opts.event ?? eventId;
    const session = await db!.eventSession.create({
      data: {
        eventId: ev,
        startsAt: new Date(Date.now() + 3 * 86_400_000),
        endsAt: new Date(Date.now() + 3 * 86_400_000 + 2 * 3_600_000),
      },
    });
    const tt = await db!.ticketType.create({
      data: {
        eventSessionId: session.id,
        name: 'GA',
        priceMinor: opts.amountMinor,
        quantityTotal: 1,
        inventory: { create: { quantityTotal: 1, quantityHeld: 1 } },
      },
    });
    const booking = await db!.booking.create({
      data: {
        organizationId: orgId,
        eventId: ev,
        eventSessionId: session.id,
        buyerEmail: `buyer+${suffix}@example.com`,
        buyerName: 'Buyer',
        holdExpiresAt: new Date(Date.now() + 10 * 60_000),
        status: 'PENDING_PAYMENT',
        currency: opts.currency,
        subtotalMinor: opts.amountMinor,
        totalMinor: opts.amountMinor,
        paymentFeeMinor: opts.paymentFeeMinor ?? 0,
        reference: `AF-${suffix}-${n}`,
        items: {
          create: {
            ticketTypeId: tt.id,
            quantity: 1,
            unitPriceMinor: opts.amountMinor,
            lineTotalMinor: opts.amountMinor,
          },
        },
        payment: {
          create: {
            amountMinor: opts.amountMinor,
            currency: opts.currency,
            provider: opts.provider,
          },
        },
      },
    });
    return booking.id;
  }

  /** The provider tells us the payment succeeded: the real confirmation. */
  async function confirm(bookingId: string, providerRef: string, amountMinor: number) {
    await payments.processVerifiedEvent({
      type: 'payment.succeeded',
      bookingId,
      providerRef,
      amountMinor,
    });
    const b = await db!.booking.findUnique({
      where: { id: bookingId },
      include: { payment: true },
    });
    return { status: b.status as string, payment: b.payment };
  }

  const paymentOf = (bookingId: string) => db!.payment.findUnique({ where: { bookingId } });
  /** Every due payment in the database, so other suites' rows cannot crowd ours out. */
  const sweep = (now?: Date) => recorder.recordDue({ now, batchSize: 1_000 });

  maybe('Stripe: the balance-transaction fee is recorded after the payment succeeded', async () => {
    const id = await hold({ provider: 'stripe', currency: 'USD', amountMinor: 1_000 });
    const ref = `pi_${suffix}_stripe`;
    answers.set(ref, {
      kind: 'KNOWN',
      feeMinor: 63,
      taxMinor: 0,
      currency: 'USD',
      source: 'stripe_balance_transaction',
    });
    const before = asked.length;
    const confirmed = await confirm(id, ref, 1_000);
    // Confirmation never asks the provider for the fee: that happens afterwards.
    expect(asked.length).toBe(before);
    expect(confirmed.status).toBe('CONFIRMED');
    expect(confirmed.payment).toMatchObject({
      status: 'SUCCEEDED',
      processingFeeMinor: null,
      processingFeeState: 'PENDING',
    });

    await sweep();
    expect(await paymentOf(id)).toMatchObject({
      processingFeeMinor: 63,
      processingFeeState: 'RECORDED',
      processingFeeAttempts: 1,
    });
    expect(asked).toContain(ref);
  });

  maybe('Razorpay: the captured payment fee (GST included) is recorded after success', async () => {
    const id = await hold({ provider: 'razorpay', currency: 'INR', amountMinor: 10_000 });
    const ref = `pay_${suffix}_rzp`;
    answers.set(ref, {
      kind: 'KNOWN',
      feeMinor: 236,
      taxMinor: 36,
      currency: 'INR',
      source: 'razorpay_payment_fee',
      method: 'netbanking',
      international: false,
    });
    expect((await confirm(id, ref, 10_000)).status).toBe('CONFIRMED');
    await sweep();
    // With the fee: its GST part, how the buyer paid and that it was domestic (#779).
    expect(await paymentOf(id)).toMatchObject({
      processingFeeMinor: 236,
      processingFeeTaxMinor: 36,
      providerPaymentMethod: 'netbanking',
      providerInternational: false,
      processingFeeState: 'RECORDED',
    });
  });

  maybe(
    'a provider that throws never touches confirmation; the fee is asked again later',
    async () => {
      const id = await hold({ provider: 'stripe', currency: 'USD', amountMinor: 2_500 });
      const ref = `pi_${suffix}_throws`;
      answers.set(ref, new Error('Stripe is down'));
      const confirmed = await confirm(id, ref, 2_500);
      expect(confirmed.status).toBe('CONFIRMED');
      expect(confirmed.payment!.status).toBe('SUCCEEDED');

      const first = await sweep();
      expect(first.retryLater).toBeGreaterThanOrEqual(1);
      const after = await paymentOf(id);
      expect(after).toMatchObject({
        status: 'SUCCEEDED',
        processingFeeMinor: null,
        processingFeeState: 'PENDING',
        processingFeeAttempts: 1,
      });
      expect((await db!.booking.findUnique({ where: { id } })).status).toBe('CONFIRMED');

      // Not asked again until its gap has passed.
      const count = () => asked.filter((r) => r === ref).length;
      await sweep();
      expect(count()).toBe(1);

      // Two minutes on, the provider answers and the fee is recorded.
      answers.set(ref, {
        kind: 'KNOWN',
        feeMinor: 103,
        taxMinor: 0,
        currency: 'USD',
        source: 'stripe_balance_transaction',
      });
      await sweep(new Date(Date.now() + 2 * 60_000));
      expect(count()).toBe(2);
      expect(await paymentOf(id)).toMatchObject({
        processingFeeMinor: 103,
        processingFeeState: 'RECORDED',
        processingFeeAttempts: 2,
      });
    },
  );

  maybe(
    'never overwrites a fee: neither one already there nor one written while asking',
    async () => {
      // Already recorded (say by an operator): never asked, never changed.
      const a = await hold({ provider: 'stripe', currency: 'USD', amountMinor: 1_000 });
      const refA = `pi_${suffix}_already`;
      answers.set(refA, {
        kind: 'KNOWN',
        feeMinor: 999,
        taxMinor: 0,
        currency: 'USD',
        source: 'stripe_balance_transaction',
      });
      await confirm(a, refA, 1_000);
      await db!.payment.update({ where: { bookingId: a }, data: { processingFeeMinor: 61 } });

      // Written by somebody else between the read and the write: theirs stands.
      const b = await hold({ provider: 'razorpay', currency: 'INR', amountMinor: 10_000 });
      const refB = `pay_${suffix}_race`;
      answers.set(refB, async () => {
        await db!.payment.update({ where: { bookingId: b }, data: { processingFeeMinor: 240 } });
        return {
          kind: 'KNOWN',
          feeMinor: 236,
          taxMinor: 36,
          currency: 'INR',
          source: 'razorpay_payment_fee',
        };
      });
      await confirm(b, refB, 10_000);

      const result = await sweep();
      expect(asked).not.toContain(refA);
      expect(asked).toContain(refB);
      expect(result.alreadySet).toBeGreaterThanOrEqual(1);
      expect((await paymentOf(a))!.processingFeeMinor).toBe(61);
      expect((await paymentOf(b))!.processingFeeMinor).toBe(240);
    },
  );

  maybe('never backfills a payment that succeeded before this release', async () => {
    const id = await hold({ provider: 'stripe', currency: 'USD', amountMinor: 1_000 });
    const ref = `pi_${suffix}_historic`;
    answers.set(ref, {
      kind: 'KNOWN',
      feeMinor: 59,
      taxMinor: 0,
      currency: 'USD',
      source: 'stripe_balance_transaction',
    });
    await confirm(id, ref, 1_000);
    // What the migration leaves on every older payment: no state, so never read.
    await db!.payment.update({ where: { bookingId: id }, data: { processingFeeState: null } });
    await sweep();
    expect(asked).not.toContain(ref);
    expect(await paymentOf(id)).toMatchObject({
      processingFeeMinor: null,
      processingFeeState: null,
      processingFeeAttempts: null,
    });
  });

  maybe('refuses a fee in another currency than the payment, and leaves it empty', async () => {
    const id = await hold({ provider: 'stripe', currency: 'USD', amountMinor: 1_000 });
    const ref = `pi_${suffix}_eur`;
    answers.set(ref, {
      kind: 'KNOWN',
      feeMinor: 55,
      taxMinor: 0,
      currency: 'EUR',
      source: 'stripe_balance_transaction',
    });
    await confirm(id, ref, 1_000);
    await sweep();
    expect(await paymentOf(id)).toMatchObject({
      processingFeeMinor: null,
      processingFeeState: 'CURRENCY_MISMATCH',
    });
    // Settled: not asked again, even much later.
    await sweep(new Date(Date.now() + 3 * 3_600_000));
    expect(asked.filter((r) => r === ref)).toHaveLength(1);
  });

  maybe(
    'the cancel preview never uses the buyer fee: actual, looked up, else estimated',
    async () => {
      const ev = await newEvent();
      // A $10 Stripe ticket whose buyer paid a 22c payment fee (the QA case).
      const id = await hold({
        provider: 'stripe',
        currency: 'USD',
        amountMinor: 1_000,
        event: ev,
        paymentFeeMinor: 22,
      });
      const ref = `pi_${suffix}_preview`;
      answers.set(ref, new Error('Stripe is down'));
      await confirm(id, ref, 1_000);

      // Provider unreachable, nothing recorded: the published Stripe rate, 2.9% + 30c = 59c.
      let preview = await events.adminCancelPreview(ev);
      expect(preview.processingCost).toMatchObject({
        count: 1,
        totals: [{ currency: 'USD', amountMinor: 59 }],
        estimated: true,
        basis: { recorded: 0, lookedUp: 0, estimated: 1, noFee: 0 },
        estimateRates: ['Stripe 2.9% + 30c'],
      });

      // The provider answers: its figure, read only - nothing is written for the preview.
      answers.set(ref, {
        kind: 'KNOWN',
        feeMinor: 63,
        taxMinor: 0,
        currency: 'USD',
        source: 'stripe_balance_transaction',
      });
      preview = await events.adminCancelPreview(ev);
      expect(preview.processingCost).toMatchObject({
        totals: [{ currency: 'USD', amountMinor: 63 }],
        estimated: false,
        basis: { recorded: 0, lookedUp: 1, estimated: 0, noFee: 0 },
      });
      expect((await paymentOf(id))!.processingFeeMinor).toBeNull();

      // Recorded: the recorded figure, without asking.
      await db!.payment.update({ where: { bookingId: id }, data: { processingFeeMinor: 64 } });
      const askedBefore = asked.length;
      preview = await events.adminCancelPreview(ev);
      expect(asked.length).toBe(askedBefore);
      expect(preview.processingCost).toMatchObject({
        totals: [{ currency: 'USD', amountMinor: 64 }],
        basis: { recorded: 1, lookedUp: 0, estimated: 0, noFee: 0 },
      });
    },
  );
});
