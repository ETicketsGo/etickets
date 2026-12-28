import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import { AppModule } from '../app.module';
import { BookingsService } from './bookings.service';
import { ProcessingFeesService } from '../admin/processing-fees.service';
import { PaymentsService } from '../payments/payments.service';
import { processingFeeSplit } from '../finance/processing-fee-split';
import { providerCostMinor, type ProviderCostRate } from '../pricing/processing-cost';

/**
 * integration-real-postgres - COST RECOVERY through the REAL booking path.
 *
 * Proves what only a database can: the migration leaves every market FLAT with the provider
 * rates prefilled; an administrator switches a market to COST_RECOVERY with a reason (history
 * row + mode); a booking is then charged exactly the provider's cost on its total and stores the
 * mode and provider rates; a coupon re-price after switching back to FLAT keeps the snapshot;
 * ORGANIZER_PAYS is priced on what the buyer pays, without a gross-up; a free event stays free;
 * and the finance split reads the provider's GST, the international extra and each method.
 *
 * Runs in SGD (Stripe rounding), a market no other suite sells in. Skips without a DB.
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

const tag = `pcr-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const DAY = 86_400_000;
const CUR = 'SGD';
const STRIPE: ProviderCostRate = {
  model: 'stripe',
  percentBps: 290,
  fixedMinor: 30,
  taxOnFeeBps: 0,
};

describe('integration-real-postgres: processing fee cost recovery', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let mod: TestingModule | undefined;
  let available = false;
  let bookings: BookingsService;
  let fees: ProcessingFeesService;
  let payments: PaymentsService;
  let adminId = '';
  let orgId = '';
  let venueId = '';
  let seq = 0;

  async function event(priceMinor: number, isFree = false, feeMode = 'CUSTOMER_PAYS') {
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
        feeMode: feeMode as never,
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

  /** The market's setting now, as the admin card would send it back as `expected`. */
  async function seen() {
    const row = await db!.processingFeeSetting.findUnique({ where: { currency: CUR } });
    return {
      percentBps: row?.percentBps ?? 200,
      fixedMinor: row?.fixedMinor ?? 0,
      mode: (row?.mode === 'COST_RECOVERY' ? 'COST_RECOVERY' : 'FLAT') as 'FLAT' | 'COST_RECOVERY',
      // No stored provider rates read as the published Stripe rate.
      provider: {
        percentBps: row?.providerPercentBps ?? 290,
        fixedMinor: row?.providerFixedMinor ?? 30,
        taxOnFeeBps: row?.providerTaxOnFeeBps ?? 0,
      },
    };
  }

  /** Set the market through the admin service, from whatever it is now. */
  async function setMode(mode: 'FLAT' | 'COST_RECOVERY', reason = `Integration test ${tag}`) {
    const expected = await seen();
    if (expected.mode === mode) return;
    await fees.update(adminId, CUR, {
      percentBps: expected.percentBps,
      fixedMinor: expected.fixedMinor,
      mode,
      provider: { percentBps: 290, fixedMinor: 30, taxOnFeeBps: 0 },
      reason,
      expected,
    });
  }

  /** Pay for a held booking: a captured payment, confirmed by the real confirmation path. */
  async function pay(
    bookingId: string,
    providerCost: number | null,
    extra: { tax?: number; method?: string; international?: boolean } = {},
  ) {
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
    if (providerCost !== null) {
      await db!.payment.update({
        where: { bookingId },
        data: {
          processingFeeMinor: providerCost,
          processingFeeState: 'RECORDED',
          processingFeeTaxMinor: extra.tax ?? null,
          providerPaymentMethod: extra.method ?? null,
          providerInternational: extra.international ?? null,
        },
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
          city: 'Singapore',
          country: 'Singapore',
          timezone: 'Asia/Singapore',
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

  maybe('the migration leaves INR and USD FLAT with the provider rates prefilled', async () => {
    const rows = await db!.processingFeeSetting.findMany({
      where: { currency: { in: ['INR', 'USD'] } },
      orderBy: { currency: 'asc' },
    });
    expect(
      rows.map((r: Record<string, unknown>) => [
        r.currency,
        r.mode,
        r.percentBps,
        r.fixedMinor,
        r.providerPercentBps,
        r.providerFixedMinor,
        r.providerTaxOnFeeBps,
      ]),
    ).toEqual([
      ['INR', 'FLAT', 200, 0, 200, 0, 1800],
      ['USD', 'FLAT', 200, 0, 290, 30, 0],
    ]);
  });

  maybe(
    'switched to COST_RECOVERY: the fee is the provider cost on the total, snapshotted; FLAT again keeps it',
    async () => {
      await setMode('FLAT');
      const e = await event(1_000);
      const flat = await book(e, 2);
      const flatRow = await db!.booking.findUniqueOrThrow({ where: { id: flat.id } });
      // FLAT 2% of (20.00 + 5.00 booking fee) = 0.50.
      expect([flatRow.paymentFeeMinor, flatRow.paymentFeeMode]).toEqual([50, 'FLAT']);

      await setMode('COST_RECOVERY', `Owner decision: recover cost only ${tag}`);
      const history = await db!.processingFeeSettingChange.findFirstOrThrow({
        where: { currency: CUR, newMode: 'COST_RECOVERY' },
        orderBy: { createdAt: 'desc' },
      });
      expect(history.reason).toContain('recover cost only');
      expect(history.newProviderPercentBps).toBe(290);

      const cr = await book(e, 2);
      const row = await db!.booking.findUniqueOrThrow({ where: { id: cr.id } });
      // Stripe 2.9% + 30c on the whole charge, fee included: exactly covered, no buffer.
      expect(row.paymentFeeMinor).toBe(providerCostMinor(row.totalMinor, STRIPE));
      expect(row.paymentFeeMinor - 1).toBeLessThan(providerCostMinor(row.totalMinor - 1, STRIPE));
      expect([row.bookingFeeMinor, row.paymentFeeMinor, row.totalMinor]).toEqual([500, 106, 2_606]);
      expect([
        row.paymentFeeMode,
        row.providerFeeModel,
        row.providerFeeBps,
        row.providerFeeFixedMinor,
        row.providerFeeTaxBps,
      ]).toEqual(['COST_RECOVERY', 'stripe', 290, 30, 0]);
      // The FLAT booking made before the switch did not move.
      const still = await db!.booking.findUniqueOrThrow({ where: { id: flat.id } });
      expect([still.paymentFeeMinor, still.totalMinor]).toEqual([50, 2_550]);

      // Back to FLAT; a coupon on the cost-recovery booking re-prices it at ITS snapshot.
      await setMode('FLAT');
      const code = `CR${seq}${Date.now()}`.slice(0, 20);
      await db!.coupon.create({
        data: { organizationId: orgId, code, type: 'FIXED', value: 500, currency: CUR },
      });
      await bookings.applyCoupon(null, cr.id, code, { guestSessionVerified: true });
      const couponed = await db!.booking.findUniqueOrThrow({ where: { id: cr.id } });
      expect(couponed.discountMinor).toBe(500);
      expect(couponed.paymentFeeMode).toBe('COST_RECOVERY');
      expect(couponed.paymentFeeMinor).toBe(providerCostMinor(couponed.totalMinor, STRIPE));
    },
    240_000,
  );

  maybe(
    'a smaller coupon after a bigger one: the processing fee follows the cost, the booking fee never rises',
    async () => {
      // Review finding: the old whole-fee ceiling held the processing fee at the value it had
      // under the bigger discount, so the total rose but the fee did not (14c short on $11.48).
      await setMode('COST_RECOVERY');
      const e = await event(1_000);
      const b = await book(e, 2);
      const big = `CB${seq}${Date.now()}`.slice(0, 20);
      const small = `CS${seq}${Date.now()}`.slice(0, 20);
      await db!.coupon.createMany({
        data: [
          { organizationId: orgId, code: big, type: 'FIXED', value: 1_500, currency: CUR },
          { organizationId: orgId, code: small, type: 'FIXED', value: 100, currency: CUR },
        ],
      });
      await bookings.applyCoupon(null, b.id, big, { guestSessionVerified: true });
      const afterBig = await db!.booking.findUniqueOrThrow({ where: { id: b.id } });
      expect(afterBig.paymentFeeMinor).toBe(providerCostMinor(afterBig.totalMinor, STRIPE));

      await bookings.applyCoupon(null, b.id, small, { guestSessionVerified: true });
      const afterSmall = await db!.booking.findUniqueOrThrow({ where: { id: b.id } });
      expect(afterSmall.discountMinor).toBe(100);
      expect(afterSmall.totalMinor).toBeGreaterThan(afterBig.totalMinor);
      // Covers Stripe's cost on the new, larger total, exactly.
      expect(afterSmall.paymentFeeMinor).toBe(providerCostMinor(afterSmall.totalMinor, STRIPE));
      expect(afterSmall.paymentFeeMinor).toBeGreaterThan(afterBig.paymentFeeMinor);
      // The booking fee keeps the old charge as its ceiling.
      expect(afterSmall.bookingFeeMinor).toBeLessThanOrEqual(afterBig.bookingFeeMinor);
    },
    240_000,
  );

  maybe('ORGANIZER_PAYS: the cost on what the buyer pays, with no gross-up', async () => {
    await setMode('COST_RECOVERY');
    const e = await event(1_000, false, 'ORGANIZER_PAYS');
    const b = await book(e, 2);
    const row = await db!.booking.findUniqueOrThrow({ where: { id: b.id } });
    expect(row.totalMinor).toBe(2_000);
    expect(row.paymentFeeMinor).toBe(providerCostMinor(2_000, STRIPE)); // 58 + 30 = 88
    expect(row.organizerFeeMinor).toBe(row.bookingFeeMinor + row.paymentFeeMinor);
  });

  maybe('a free event stays free in COST_RECOVERY', async () => {
    await setMode('COST_RECOVERY');
    const e = await event(0, true);
    const b = await book(e, 3);
    const row = await db!.booking.findUniqueOrThrow({ where: { id: b.id } });
    expect([row.bookingFeeMinor, row.paymentFeeMinor, row.totalMinor]).toEqual([0, 0, 0]);
  });

  maybe(
    'finance split: provider GST, the absorbed international extra, and each method',
    async () => {
      await setMode('COST_RECOVERY');
      const before = (await processingFeeSplit(db!, { organizationIds: [orgId] })).find(
        (s) => s.currency === CUR,
      );
      const e = await event(1_000);
      const domestic = await book(e, 1);
      const foreign = await book(e, 1);
      const unknown = await book(e, 1);
      const dRow = await db!.booking.findUniqueOrThrow({ where: { id: domestic.id } });
      const domesticCost = providerCostMinor(dRow.totalMinor, STRIPE);
      // A foreign card costs more than the domestic rate: 4.4% + 30c, say.
      const foreignCost = domesticCost + 23;
      await pay(domestic.id, domesticCost, { tax: 0, method: 'card', international: false });
      await pay(foreign.id, foreignCost, { tax: 0, method: 'card', international: true });
      await pay(unknown.id, null);
      const split = (await processingFeeSplit(db!, { organizationIds: [orgId] })).find(
        (s) => s.currency === CUR,
      )!;
      const d = (
        k:
          | 'payments'
          | 'knownCostPayments'
          | 'unknownCostPayments'
          | 'differenceMinor'
          | 'internationalPayments'
          | 'internationalExtraMinor'
          | 'providerTaxKnownPayments',
      ) => (split[k] as number) - ((before?.[k] as number) ?? 0);
      expect(d('payments')).toBe(3);
      expect(d('knownCostPayments')).toBe(2);
      expect(d('unknownCostPayments')).toBe(1);
      // Cost recovery covers the domestic payment exactly; the foreign one is short by its extra.
      expect(d('differenceMinor')).toBe(-23);
      expect(d('internationalPayments')).toBe(1);
      expect(d('internationalExtraMinor')).toBe(23);
      expect(d('providerTaxKnownPayments')).toBe(2);
      const card = split.byMethod.find((m) => m.method === 'card')!;
      expect(card.knownCostPayments).toBeGreaterThanOrEqual(2);
      expect(split.byMethod.some((m) => m.method === 'unknown')).toBe(true);
    },
    240_000,
  );
});
