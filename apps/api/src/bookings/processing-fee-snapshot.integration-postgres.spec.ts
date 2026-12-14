import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import { AppModule } from '../app.module';
import { BookingsService } from './bookings.service';
import { ProcessingFeesService } from '../admin/processing-fees.service';
import { PaymentsService } from '../payments/payments.service';
import { RefundsService } from '../refunds/refunds.service';
import { FinanceOverviewService } from '../payouts/finance-overview.service';
import { processingFeeSplit } from '../finance/processing-fee-split';

/**
 * integration-real-postgres - the per-market processing fee through the REAL booking path.
 *
 * Proves what only a database can: a booking stores the processing fee AND the rate it was
 * priced at; an administrator's later change prices new bookings only (the stored booking, a
 * coupon re-price of it, its cancellation refund and a buyer's partial refund all keep the old
 * snapshot); a free event stays free; and the finance split reads collected vs recorded cost.
 *
 * Runs in NZD - a market no other suite sells in - so changing its rate cannot move another
 * suite's prices while suites run in parallel. Skips (never fabricates a pass) without a DB.
 */
function loadDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const p of ['../../../.env', '../../../../.env']) {
    try {
      const txt = readFileSync(resolve(__dirname, p), 'utf8');
      const m = txt.match(/^DATABASE_URL=(.*)$/m);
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

const tag = `pfs-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const DAY = 86_400_000;
const CUR = 'NZD';

describe('integration-real-postgres: processing fee per market, snapshot on the booking', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let mod: TestingModule | undefined;
  let available = false;
  let bookings: BookingsService;
  let fees: ProcessingFeesService;
  let payments: PaymentsService;
  let refunds: RefundsService;
  let overview: FinanceOverviewService;
  let adminId = '';
  let orgId = '';
  let venueId = '';
  let seq = 0;

  async function event(priceMinor: number, isFree = false) {
    const n = ++seq;
    const ev = await db!.event.create({
      data: {
        organizationId: orgId,
        venueId,
        title: `Processing ${tag} ${n}`,
        slug: `processing-${tag}-${n}`,
        category: 'Music',
        status: 'PUBLISHED',
        isFree,
      },
    });
    const startsAt = new Date(Date.now() + 10 * DAY);
    const session = await db!.eventSession.create({
      data: { eventId: ev.id, startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000) },
    });
    const tt = await db!.ticketType.create({
      data: {
        eventSessionId: session.id,
        name: 'General',
        priceMinor,
        currency: CUR,
        quantityTotal: 100,
        maxPerOrder: 10,
      },
    });
    await db!.ticketInventory.create({ data: { ticketTypeId: tt.id, quantityTotal: 100 } });
    return { eventId: ev.id, sessionId: session.id, ticketTypeId: tt.id };
  }

  type Booked = { id: string; fees: Record<string, number> };
  const book = async (e: { sessionId: string; ticketTypeId: string }, quantity: number) => {
    const n = ++seq;
    return (await bookings.create(null, {
      eventSessionId: e.sessionId,
      items: [{ ticketTypeId: e.ticketTypeId, quantity }],
      buyerName: `Buyer ${n}`,
      buyerEmail: `buyer-${n}-${tag}@test.invalid`,
    } as never)) as unknown as Booked;
  };

  /** Set the market's rate through the admin service, from whatever it is now. */
  async function setRate(percentBps: number, fixedMinor: number) {
    const now = await db!.processingFeeSetting.findUnique({ where: { currency: CUR } });
    const expected = now
      ? { percentBps: now.percentBps, fixedMinor: now.fixedMinor }
      : { percentBps: 200, fixedMinor: 0 };
    if (expected.percentBps === percentBps && expected.fixedMinor === fixedMinor) return;
    await fees.update(adminId, CUR, {
      percentBps,
      fixedMinor,
      reason: `Integration test ${tag}`,
      expected,
    });
  }

  /** Pay for a held booking: a captured payment, confirmed by the real confirmation path. */
  async function pay(bookingId: string, providerCostMinor: number | null) {
    const b = await db!.booking.findUniqueOrThrow({ where: { id: bookingId } });
    await db!.payment.upsert({
      where: { bookingId },
      create: { bookingId, amountMinor: b.totalMinor, currency: CUR, provider: 'mock' },
      update: {},
    });
    await payments.processVerifiedEvent({
      type: 'payment.succeeded',
      bookingId,
      providerRef: `ref-${bookingId}`,
      amountMinor: b.totalMinor,
    } as never);
    if (providerCostMinor !== null) {
      await db!.payment.update({
        where: { bookingId },
        data: { processingFeeMinor: providerCostMinor, processingFeeState: 'RECORDED' },
      });
    }
  }

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db!.$queryRaw`SELECT 1 FROM "ProcessingFeeSetting" LIMIT 1`;
      available = true;
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - DB unavailable or not migrated');
      return;
    }
    process.env.DATABASE_URL = url;
    process.env.APP_ENV = process.env.APP_ENV ?? 'LOCAL';
    mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await mod.init();
    bookings = mod.get(BookingsService);
    fees = mod.get(ProcessingFeesService);
    payments = mod.get(PaymentsService);
    refunds = mod.get(RefundsService);
    overview = mod.get(FinanceOverviewService);

    adminId = (
      await db!.user.create({
        data: {
          email: `admin-${tag}@test.invalid`,
          fullName: 'Fee Admin',
          passwordHash: 'not-a-real-hash',
          roles: ['ADMIN'],
        },
      })
    ).id;
    orgId = (
      await db!.organization.create({
        data: { name: `Processing Org ${tag}`, slug: `processing-org-${tag}`, status: 'APPROVED' },
      })
    ).id;
    venueId = (
      await db!.venue.create({
        data: {
          organizationId: orgId,
          name: `Processing Hall ${tag}`,
          city: 'Auckland',
          country: 'New Zealand',
          timezone: 'Pacific/Auckland',
        },
      })
    ).id;
  }, 180_000);

  afterAll(async () => {
    if (db && available) {
      const bookingWhere = { organizationId: orgId };
      const steps: Array<() => Promise<unknown>> = [
        () => db!.refund.deleteMany({ where: { organizationId: orgId } }),
        () => db!.ticket.deleteMany({ where: { booking: bookingWhere } }),
        () => db!.receipt.deleteMany({ where: { booking: bookingWhere } }),
        () => db!.bookingTaxLine.deleteMany({ where: { booking: bookingWhere } }),
        () => db!.paymentAttempt.deleteMany({ where: { payment: { booking: bookingWhere } } }),
        () => db!.payment.deleteMany({ where: { booking: bookingWhere } }),
        () => db!.bookingItem.deleteMany({ where: { booking: bookingWhere } }),
        () => db!.booking.deleteMany({ where: bookingWhere }),
        () => db!.coupon.deleteMany({ where: { organizationId: orgId } }),
        () =>
          db!.ticketInventory.deleteMany({
            where: { ticketType: { eventSession: { event: { organizationId: orgId } } } },
          }),
        () =>
          db!.ticketType.deleteMany({
            where: { eventSession: { event: { organizationId: orgId } } },
          }),
        () => db!.eventSession.deleteMany({ where: { event: { organizationId: orgId } } }),
        () => db!.event.deleteMany({ where: { organizationId: orgId } }),
        () => db!.venue.deleteMany({ where: { organizationId: orgId } }),
        () => db!.organization.deleteMany({ where: { id: orgId } }),
      ];
      for (const step of steps) await step().catch(() => undefined);
      await db.$disconnect();
    }
    await mod?.close();
  }, 180_000);

  const maybe = (name: string, fn: () => Promise<void>, timeout = 120_000) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      timeout,
    );

  maybe('the deploy seeds INR and USD at 2%, no fixed part, with a history row each', async () => {
    const rows = await db!.processingFeeSetting.findMany({
      where: { currency: { in: ['INR', 'USD'] } },
      orderBy: { currency: 'asc' },
    });
    // Another suite may not change these two markets; the seed is the deploy default.
    expect(
      rows.map((r: { currency: string; percentBps: number; fixedMinor: number }) => [
        r.currency,
        r.percentBps,
        r.fixedMinor,
      ]),
    ).toEqual([
      ['INR', 200, 0],
      ['USD', 200, 0],
    ]);
  });

  maybe(
    'a booking keeps its fee and rate; a later change prices new bookings, coupons and refunds use the snapshot',
    async () => {
      // No NZD fee bands exist, so the built-in defaults price the booking fee: Rs-5-style 500
      // per booking for tickets under 199.00. 2 x 10.00 -> booking fee 5.00.
      await setRate(300, 30);
      const e = await event(1_000);
      const first = await book(e, 2);
      const row = await db!.booking.findUniqueOrThrow({ where: { id: first.id } });
      // 3% of (20.00 + 5.00) = 0.75, + 0.30 = 1.05; total 26.05.
      expect([
        row.bookingFeeMinor,
        row.paymentFeeMinor,
        row.paymentFeeBps,
        row.paymentFeeFixedMinor,
        row.totalMinor,
      ]).toEqual([500, 105, 300, 30, 2_605]);

      // An administrator changes the rate. The booking already made does not move.
      await setRate(250, 0);
      const after = await db!.booking.findUniqueOrThrow({ where: { id: first.id } });
      expect([after.paymentFeeMinor, after.paymentFeeBps, after.totalMinor]).toEqual([
        105, 300, 2_605,
      ]);

      // A new booking is priced at the new rate: 2.5% of 25.00 = 0.625 -> 0.63 (half up).
      const second = await book(e, 2);
      const secondRow = await db!.booking.findUniqueOrThrow({ where: { id: second.id } });
      expect([secondRow.paymentFeeMinor, secondRow.paymentFeeBps, secondRow.totalMinor]).toEqual([
        63, 250, 2_563,
      ]);

      // A coupon applied to the FIRST booking re-prices it at ITS rate (3% + 30c), not 2.5%:
      // 5.00 off -> 15.00 + 5.00 booking fee; 3% of 20.00 = 0.60 + 0.30 = 0.90.
      const code = `PF${seq}${Date.now()}`.slice(0, 20);
      await db!.coupon.create({
        data: { organizationId: orgId, code, type: 'FIXED', value: 500, currency: CUR },
      });
      await bookings.applyCoupon(null, first.id, code, { guestSessionVerified: true });
      const couponed = await db!.booking.findUniqueOrThrow({ where: { id: first.id } });
      expect([
        couponed.discountMinor,
        couponed.paymentFeeMinor,
        couponed.paymentFeeBps,
        couponed.totalMinor,
      ]).toEqual([500, 90, 300, 1_500 + 500 + 90]);

      // Paid, then the show is cancelled: the buyer gets back everything they paid, the
      // processing fee at the rate they were charged included.
      await pay(first.id, 88);
      const cancelled = await refunds.openForCancelledSession(first.id, 'Show cancelled (test)');
      const refund = await db!.refund.findFirstOrThrow({ where: { bookingId: first.id } });
      expect(cancelled).toBeTruthy();
      expect(refund.amountMinor).toBe(couponed.totalMinor);
      // The organizer is not charged our fees back: those are the platform's share.
      expect(refund.platformFeeRefundedMinor).toBe(500 + 90);
    },
    240_000,
  );

  maybe('a buyer refund of one ticket returns that ticket only; fees stay as stored', async () => {
    await setRate(300, 30);
    const e = await event(1_000);
    const b = await book(e, 2);
    await pay(b.id, null);
    const tickets = await db!.ticket.findMany({
      where: { bookingId: b.id },
      orderBy: { id: 'asc' },
    });
    expect(tickets).toHaveLength(2);
    await setRate(250, 0);
    await refunds.requestAsGuest({
      bookingId: b.id,
      ticketIds: [tickets[0].id],
      reason: 'Cannot attend (test)',
    } as never);
    const refund = await db!.refund.findFirstOrThrow({ where: { bookingId: b.id } });
    expect(refund.amountMinor).toBe(1_000);
    expect(refund.platformFeeRefundedMinor).toBe(0);
    const row = await db!.booking.findUniqueOrThrow({ where: { id: b.id } });
    expect([row.paymentFeeMinor, row.paymentFeeBps, row.paymentFeeFixedMinor]).toEqual([
      105, 300, 30,
    ]);
  });

  maybe('a free event stays free: no booking fee, no processing fee, no payment', async () => {
    await setRate(300, 30);
    const e = await event(0, true);
    const b = await book(e, 4);
    const row = await db!.booking.findUniqueOrThrow({
      where: { id: b.id },
      include: { payment: true },
    });
    expect([row.bookingFeeMinor, row.paymentFeeMinor, row.totalMinor]).toEqual([0, 0, 0]);
    expect(row.payment).toBeNull();
  });

  maybe(
    'finance splits processing collected, recorded provider cost, unknown and the difference',
    async () => {
      const before = (await processingFeeSplit(db!, { organizationIds: [orgId] })).find(
        (s) => s.currency === CUR,
      );
      await setRate(300, 30);
      const e = await event(1_000);
      const known = await book(e, 1); // 3% of 15.00 = 0.45 + 0.30 = 0.75
      const unknown = await book(e, 1);
      await pay(known.id, 70);
      await pay(unknown.id, null);
      const split = (await processingFeeSplit(db!, { organizationIds: [orgId] })).find(
        (s) => s.currency === CUR,
      )!;
      const d = (k: keyof typeof split) => (split[k] as number) - ((before?.[k] as number) ?? 0);
      expect(d('payments')).toBe(2);
      expect(d('processingFeesMinor')).toBe(75 + 75);
      expect(d('knownCostPayments')).toBe(1);
      expect(d('unknownCostPayments')).toBe(1);
      expect(d('providerCostMinor')).toBe(70);
      expect(d('processingFeesOnKnownMinor')).toBe(75);
      expect(d('differenceMinor')).toBe(5);
      expect(d('processingFeesReturnedMinor')).toBe(0);

      // The show is cancelled: the buyer gets the processing fee back, the provider keeps its
      // cost. The fee is still counted as charged, but shown as given back and no longer
      // counted as covering the cost (review F1: it used to show +5 here instead of -70).
      await refunds.openForCancelledSession(known.id, 'Show cancelled (test)');
      await db!.refund.updateMany({
        where: { bookingId: known.id, sessionCancelled: true },
        data: { status: 'COMPLETED' },
      });
      const after = (await processingFeeSplit(db!, { organizationIds: [orgId] })).find(
        (s) => s.currency === CUR,
      )!;
      const a = (k: keyof typeof after) => (after[k] as number) - ((before?.[k] as number) ?? 0);
      expect(a('processingFeesMinor')).toBe(75 + 75);
      expect(a('processingFeesReturnedMinor')).toBe(75);
      expect(a('providerCostMinor')).toBe(70);
      expect(a('processingFeesOnKnownMinor')).toBe(0);
      expect(a('differenceMinor')).toBe(-70);

      // ORGANIZER_PAYS, the buyer refunded one of two tickets before the show was cancelled:
      // that ticket's part of the organizer's fee is kept (RefundsService returns the organizer's
      // fee pro-rata to the tickets cancelled), so half the processing fee is still ours.
      // Review F1 recheck: the first fix counted all of it as given back.
      const org = await book(e, 2);
      const orgRow = await db!.booking.findUniqueOrThrow({ where: { id: org.id } });
      const fee = orgRow.paymentFeeMinor;
      const orgFee = orgRow.bookingFeeMinor + fee;
      await db!.booking.update({
        where: { id: org.id },
        data: { customerFeeMinor: 0, organizerFeeMinor: orgFee },
      });
      await pay(org.id, 80);
      await refunds.openForCancelledSession(org.id, 'Show cancelled (test)');
      await db!.refund.updateMany({
        where: { bookingId: org.id, sessionCancelled: true },
        data: { status: 'COMPLETED', organizerFeeReturnedMinor: Math.round(orgFee / 2) },
      });
      const third = (await processingFeeSplit(db!, { organizationIds: [orgId] })).find(
        (s) => s.currency === CUR,
      )!;
      const t = (k: keyof typeof third) => (third[k] as number) - ((after[k] as number) ?? 0);
      const back = Math.round((fee * Math.round(orgFee / 2)) / orgFee);
      expect(t('processingFeesMinor')).toBe(fee);
      expect(t('processingFeesReturnedMinor')).toBe(back);
      expect(t('processingFeesOnKnownMinor')).toBe(fee - back);
      expect(t('differenceMinor')).toBe(fee - back - 80);

      // The admin finance overview carries the same split, beside its unchanged totals.
      const o = await overview.overview(new Date(), [orgId]);
      const nzd = o.currencies.find((c) => c.currency === CUR)!;
      expect(nzd.processingSplit).toEqual(third);
      expect(nzd.paymentFeesMinor).toBe(third.processingFeesMinor);
    },
  );
});
