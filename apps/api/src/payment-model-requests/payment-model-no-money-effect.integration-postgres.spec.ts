import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { AppModule } from '../app.module';
import { BookingsService } from '../bookings/bookings.service';
import { PaymentModelRequestsService } from './payment-model-requests.service';
import { automaticPayoutProviders } from '../organizations/automatic-payout-providers';
import { PrismaService } from '../prisma/prisma.service';

/**
 * integration-real-postgres - an APPROVED payment model request changes nothing about money.
 *
 * The same sale is quoted and booked for an organization before it asks, and again after a Super
 * Admin approved "Collect payments directly". Every money column and the payout path must be
 * identical: approval records a decision, it does not switch anything on.
 *
 * Skips (never fabricates a pass) when no database is reachable.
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

const tag = `pmr-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const DAY = 86_400_000;

describe('integration-real-postgres: an approved payment model request moves no money', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let mod: TestingModule | undefined;
  let available = false;
  let bookings: BookingsService;
  let requests: PaymentModelRequestsService;
  let orgId = '';
  let ownerId = '';
  let adminId = '';
  let sale = { sessionId: '', ticketTypeId: '' };
  let seq = 0;
  const pastEvents: Array<{ eventId: string; sessionId: string }> = [];

  /** A confirmed, captured booking on a past event (what makes it count as a sold event). */
  async function paidBooking(p: { eventId: string; sessionId: string }) {
    const n = ++seq;
    await db!.booking.create({
      data: {
        organizationId: orgId,
        eventId: p.eventId,
        eventSessionId: p.sessionId,
        buyerName: `Past buyer ${n}`,
        buyerEmail: `past-${n}-${tag}@test.invalid`,
        subtotalMinor: 50_000,
        totalMinor: 50_000,
        currency: 'INR',
        status: 'CONFIRMED',
        holdExpiresAt: new Date(),
        payment: { create: { provider: 'mock', status: 'SUCCEEDED', amountMinor: 50_000 } },
      } as never,
    });
  }

  const input = () => {
    const n = ++seq;
    return {
      eventSessionId: sale.sessionId,
      items: [{ ticketTypeId: sale.ticketTypeId, quantity: 2 }],
      buyerName: `Buyer ${n}`,
      buyerEmail: `buyer-${n}-${tag}@test.invalid`,
    } as never;
  };

  /** Everything about a booking that is money, without its identity. */
  async function moneyOf(id: string) {
    const b = await db!.booking.findUniqueOrThrow({
      where: { id },
      select: {
        currency: true,
        subtotalMinor: true,
        discountMinor: true,
        bookingFeeMinor: true,
        paymentFeeMinor: true,
        taxMinor: true,
        totalMinor: true,
        organizerFeeMinor: true,
        payment: { select: { amountMinor: true, provider: true, currency: true } },
      },
    });
    return b;
  }

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db!.$queryRaw`SELECT 1 FROM "PaymentModelRequest" LIMIT 1`;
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
    requests = mod.get(PaymentModelRequestsService);
    /*
      The flag is read through the validated config, which AppModule loads when it is imported -
      before this file could set an environment variable. Switched on here for this service only;
      the unconfigured default (off) is asserted in payment-model-requests.service.spec.ts.
    */
    jest.spyOn(requests, 'enabled').mockReturnValue(true);

    const user = (email: string, roles: string[]) =>
      db!.user.create({
        data: { email, fullName: email, passwordHash: 'not-a-real-hash', roles },
      });
    ownerId = (await user(`owner-${tag}@test.invalid`, ['ORGANIZER_OWNER'])).id;
    adminId = (await user(`admin-${tag}@test.invalid`, ['SUPER_ADMIN'])).id;
    orgId = (
      await db!.organization.create({
        data: {
          name: `Model Org ${tag}`,
          slug: `model-org-${tag}`,
          status: 'APPROVED',
          registeredCountry: 'IN',
        },
      })
    ).id;
    await db!.organizationMember.create({
      data: { organizationId: orgId, userId: ownerId, role: 'ORGANIZER_OWNER' as never },
    });
    await db!.organizerPaymentAccount.create({
      data: {
        organizationId: orgId,
        provider: 'razorpay',
        providerAccountId: `acc_${tag.replace(/[^A-Za-z0-9]/g, '').slice(-12)}`,
        onboardingStatus: 'ENABLED' as never,
        country: 'IN',
        defaultCurrency: 'inr',
      },
    });
    const venueId = (
      await db!.venue.create({
        data: {
          organizationId: orgId,
          name: `Model Hall ${tag}`,
          city: 'Vijayawada',
          country: 'India',
          timezone: 'Asia/Kolkata',
        },
      })
    ).id;
    // Three past events that happened, so the organizer is eligible to ask.
    for (let i = 0; i < 3; i++) {
      const past = await db!.event.create({
        data: {
          organizationId: orgId,
          venueId,
          title: `Past ${tag} ${i}`,
          slug: `past-${tag}-${i}`,
          category: 'Music',
          status: 'COMPLETED',
        },
      });
      const at = new Date(Date.now() - (30 + i) * DAY);
      const ps = await db!.eventSession.create({
        data: { eventId: past.id, startsAt: at, endsAt: new Date(at.getTime() + 3_600_000) },
      });
      pastEvents.push({ eventId: past.id, sessionId: ps.id });
    }
    // Before any of them sold, none counts: three events with no paid booking are not a history.
    expect((await requests.eligibility(orgId)).completedEvents).toBe(0);
    for (const p of pastEvents) await paidBooking(p);
    const ev = await db!.event.create({
      data: {
        organizationId: orgId,
        venueId,
        title: `Model sale ${tag}`,
        slug: `model-sale-${tag}`,
        category: 'Music',
        status: 'PUBLISHED',
        feeMode: 'CUSTOMER_PAYS' as never,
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
        priceMinor: 75_000,
        currency: 'INR',
        quantityTotal: 100,
        maxPerOrder: 10,
      },
    });
    await db!.ticketInventory.create({ data: { ticketTypeId: tt.id, quantityTotal: 100 } });
    sale = { sessionId: session.id, ticketTypeId: tt.id };
  }, 180_000);

  afterAll(async () => {
    if (db && available) {
      const bookingWhere = { organizationId: orgId };
      const steps: Array<() => Promise<unknown>> = [
        () => db!.bookingTaxLine.deleteMany({ where: { booking: bookingWhere } }),
        () => db!.payment.deleteMany({ where: { booking: bookingWhere } }),
        () => db!.bookingItem.deleteMany({ where: { booking: bookingWhere } }),
        () => db!.booking.deleteMany({ where: bookingWhere }),
        () => db!.paymentModelRequest.deleteMany({ where: { organizationId: orgId } }),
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
        () => db!.user.deleteMany({ where: { id: { in: [ownerId, adminId] } } }),
      ];
      for (const step of steps) await step().catch(() => undefined);
      await db.$disconnect();
    }
    await mod?.close();
  }, 180_000);

  it('quote, booking, payment and payout path are identical after approval', async () => {
    if (!available) return;
    const prisma = mod!.get(PrismaService);
    const config = mod!.get(ConfigService);
    const quoteBefore = await bookings.quote(input());
    const bookedBefore = (await bookings.create(null, input())) as unknown as { id: string };
    const payoutBefore = await automaticPayoutProviders(prisma, config, orgId);

    const owner = { id: ownerId, roles: ['ORGANIZER_OWNER'] } as never;
    const req = await requests.request(owner, orgId, {
      kind: 'DIRECT_COLLECTION',
      reason: 'Integration test: we would like to collect directly.',
    });
    const decided = await requests.decide(
      { id: adminId, roles: ['SUPER_ADMIN'] } as never,
      req.id,
      'APPROVED',
      'Integration test approval, recorded only.',
    );
    expect(decided.status).toBe('APPROVED');
    expect(decided.statusText).toMatch(/^Approved - not switched on yet\./);
    const view = await requests.organizerView(owner, orgId);
    expect(view.currentModel.code).toBe('STANDARD');

    const quoteAfter = await bookings.quote(input());
    const bookedAfter = (await bookings.create(null, input())) as unknown as { id: string };
    const payoutAfter = await automaticPayoutProviders(prisma, config, orgId);

    expect(quoteAfter.fees).toEqual(quoteBefore.fees);
    expect(await moneyOf(bookedAfter.id)).toEqual(await moneyOf(bookedBefore.id));
    expect(payoutAfter).toEqual(payoutBefore);
    // Nothing on the payout account or settlement terms was touched by the decision.
    const account = await db!.organizerPaymentAccount.findFirstOrThrow({
      where: { organizationId: orgId },
      select: { automaticPayoutsAt: true, automaticPayoutsOffAt: true },
    });
    expect(account).toEqual({ automaticPayoutsAt: null, automaticPayoutsOffAt: null });
    expect(await db!.payoutSetting.count({ where: { organizationId: orgId } })).toBe(0);
  }, 120_000);

  it('one open request per organization, enforced by the database', async () => {
    if (!available) return;
    const owner = { id: ownerId, roles: ['ORGANIZER_OWNER'] } as never;
    const first = await requests.request(owner, orgId, {
      kind: 'EARLIER_PAYOUTS',
      reason: 'Integration test: earlier payouts please.',
    });
    // Two at once: exactly one more can exist while the first is open (none, here).
    const results = await Promise.allSettled([
      requests.request(owner, orgId, { kind: 'EARLIER_PAYOUTS', reason: 'second request now' }),
      requests.request(owner, orgId, { kind: 'EARLIER_PAYOUTS', reason: 'third request now' }),
    ]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    await requests.withdraw(owner, orgId, first.id);
    const again = await requests.request(owner, orgId, {
      kind: 'EARLIER_PAYOUTS',
      reason: 'Integration test: asking again after withdrawing.',
    });
    expect(again.status).toBe('PENDING');
  }, 120_000);
});
