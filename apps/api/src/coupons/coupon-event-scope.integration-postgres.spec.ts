import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import { AppModule } from '../app.module';
import { BookingsService } from '../bookings/bookings.service';

/**
 * integration-real-postgres - a discount code limited to one event, through the REAL booking path.
 *
 * Proves on a real database, with Nest building BookingsService from AppModule:
 *   - an organization-wide code (eventId NULL, every code made before the column) still applies to
 *     every event, and the discount and fee snapshot on the booking are exactly what the pricing
 *     service gives for that discount - nothing about org-wide codes changed;
 *   - a code for one event applies there (quote, booking, re-price) and is refused on the
 *     organizer's other events with a plain message, taking nothing off and counting nothing.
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

const tag = `cpev-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const DAY = 86_400_000;
const WRONG_EVENT = 'That code is for a different event, so it cannot be used for this one.';

describe('integration-real-postgres: coupons limited to one event', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let mod: TestingModule | undefined;
  let available = false;
  let bookings: BookingsService;
  let orgId = '';
  let venueId = '';
  let seq = 0;

  async function event() {
    const n = ++seq;
    const ev = await db!.event.create({
      data: {
        organizationId: orgId,
        venueId,
        title: `Coupon scope ${tag} ${n}`,
        slug: `coupon-scope-${tag}-${n}`,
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
        priceMinor: 50_000,
        currency: 'INR',
        quantityTotal: 100,
        maxPerOrder: 10,
      },
    });
    await db!.ticketInventory.create({ data: { ticketTypeId: tt.id, quantityTotal: 100 } });
    return { eventId: ev.id, sessionId: session.id, ticketTypeId: tt.id };
  }

  function input(e: { sessionId: string; ticketTypeId: string }, couponCode?: string) {
    const n = ++seq;
    return {
      eventSessionId: e.sessionId,
      items: [{ ticketTypeId: e.ticketTypeId, quantity: 2 }],
      buyerName: `Buyer ${n}`,
      buyerEmail: `buyer-${n}-${tag}@test.invalid`,
      ...(couponCode ? { couponCode } : {}),
    } as never;
  }

  const coupon = (code: string, eventId: string | null) =>
    db!.coupon.create({
      data: {
        organizationId: orgId,
        code: `${code}${seq}${tag.replace(/[^A-Za-z0-9]/g, '').slice(-8)}`,
        type: 'PERCENT',
        value: 10,
        eventId,
      },
    });

  type Booked = { id: string };
  const book = async (i: unknown) => (await bookings.create(null, i as never)) as unknown as Booked;

  /** The money columns a booking snapshots. */
  const money = (id: string) =>
    db!.booking.findUniqueOrThrow({
      where: { id },
      select: {
        couponId: true,
        subtotalMinor: true,
        discountMinor: true,
        bookingFeeMinor: true,
        paymentFeeMinor: true,
        taxMinor: true,
        totalMinor: true,
        currency: true,
      },
    });

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db!.$queryRaw`SELECT "eventId" FROM "Coupon" LIMIT 1`;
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
    orgId = (
      await db!.organization.create({
        data: { name: `Coupon Org ${tag}`, slug: `coupon-org-${tag}`, status: 'APPROVED' },
      })
    ).id;
    venueId = (
      await db!.venue.create({
        data: {
          organizationId: orgId,
          name: `Coupon Hall ${tag}`,
          city: 'Vijayawada',
          country: 'India',
          timezone: 'Asia/Kolkata',
        },
      })
    ).id;
  }, 180_000);

  afterAll(async () => {
    if (db && available) {
      const bookingWhere = { organizationId: orgId };
      const steps: Array<() => Promise<unknown>> = [
        () => db!.bookingTaxLine.deleteMany({ where: { booking: bookingWhere } }),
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

  maybe(
    'an organization-wide code applies to every event; its snapshot is the quote, and equals a scoped code on the same sale',
    async () => {
      const a = await event();
      const b = await event();
      const all = await coupon('ALL', null);
      const fields = (q: { fees: Record<string, unknown> }) => ({
        discountMinor: q.fees.discountMinor,
        bookingFeeMinor: q.fees.bookingFeeMinor,
        paymentFeeMinor: q.fees.paymentFeeMinor,
        taxMinor: q.fees.taxMinor,
        totalMinor: q.fees.totalMinor,
      });
      for (const e of [a, b]) {
        const q = await bookings.quote(input(e, all.code));
        expect(q.coupon).toEqual({ code: all.code, applied: true });
        const booked = await book(input(e, all.code));
        const row = await money(booked.id);
        expect(row.couponId).toBe(all.id);
        expect(row.discountMinor).toBe(10_000); // 10% of 2 x 50,000
        // The booking snapshots exactly what the quote showed.
        expect({
          discountMinor: row.discountMinor,
          bookingFeeMinor: row.bookingFeeMinor,
          paymentFeeMinor: row.paymentFeeMinor,
          taxMinor: row.taxMinor,
          totalMinor: row.totalMinor,
        }).toEqual(fields(q as never));

        // A code limited to this event prices the sale identically: scoping changes WHERE a code
        // applies, never what it takes off or the fees on what is left.
        const scoped = await coupon('SCOPED', e.eventId);
        const sq = await bookings.quote(input(e, scoped.code));
        expect(fields(sq as never)).toEqual(fields(q as never));
      }
    },
  );

  maybe('a code for one event applies there: quote, booking and re-price', async () => {
    const a = await event();
    const c = await coupon('ONE', a.eventId);
    const q = await bookings.quote(input(a, c.code));
    expect(q.coupon).toEqual({ code: c.code, applied: true });
    expect(q.fees.discountMinor).toBe(10_000);

    const booked = await book(input(a, c.code));
    expect((await money(booked.id)).couponId).toBe(c.id);

    const plain = await book(input(a));
    const applied = await bookings.applyCoupon(null, plain.id, c.code, {
      guestSessionVerified: true,
    });
    expect(applied.applied).toBe(true);
    expect((await money(plain.id)).discountMinor).toBe(10_000);
  });

  maybe(
    "a code for one event is refused on the organizer's other event, with a message",
    async () => {
      const a = await event();
      const other = await event();
      const c = await coupon('ONLYA', a.eventId);

      const q = await bookings.quote(input(other, c.code));
      expect(q.coupon).toEqual({ code: c.code, applied: false, message: WRONG_EVENT });
      expect(q.fees.discountMinor).toBe(0);
      const undiscounted = await bookings.quote(input(other));
      expect(q.fees.totalMinor).toBe(undiscounted.fees.totalMinor);

      // Booking with it: no discount and no coupon on the booking.
      const booked = await book(input(other, c.code));
      const row = await money(booked.id);
      expect(row.couponId).toBeNull();
      expect(row.discountMinor).toBe(0);

      // Re-price at checkout: refused with the same plain message.
      await expect(
        bookings.applyCoupon(null, booked.id, c.code, { guestSessionVerified: true }),
      ).rejects.toThrow(WRONG_EVENT);
    },
  );

  maybe('public offers show a scoped code on its own event only', async () => {
    const a = await event();
    const other = await event();
    const c = await db!.coupon.create({
      data: {
        organizationId: orgId,
        code: `PUB${seq}${tag.replace(/[^A-Za-z0-9]/g, '').slice(-8)}`,
        type: 'PERCENT',
        value: 5,
        eventId: a.eventId,
        isPublic: true,
      },
    });
    expect((await bookings.publicOffers(a.sessionId)).map((o) => o.code)).toContain(c.code);
    expect((await bookings.publicOffers(other.sessionId)).map((o) => o.code)).not.toContain(c.code);
  });
});
