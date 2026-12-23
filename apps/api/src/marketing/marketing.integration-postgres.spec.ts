import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PublicEventsService } from '../events/public-events.service';
import { AdvertisedPriceService } from '../pricing/advertised-price.service';
import { MarketingService } from './marketing.service';
import { shapeShareRows, shareResultsQuery } from './share-results';

/**
 * integration-real-postgres: the share-link report and the Featured rail, on real rows.
 *
 * Report: only CONFIRMED sales count (a cancelled or pending booking never does), money is per
 * currency, tickets are ticket lines only, revenue is subtotal less discount, and another
 * organizer's sales never appear. Rail: an event is listed only while its featured window is
 * open AND it is published AND something is still to come AND it is in the visitor's scope.
 *
 * Skips (never fabricates a pass) when no database is reachable.
 */
function loadDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const p of ['../../../.env', '../../../../.env']) {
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
const DAY = 86_400_000;

describe('integration-real-postgres: marketing share report and featured rail', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  const suffix = `mkt-${Date.now()}`;
  const CITY = `Featuretown ${suffix}`;
  const ids = { org: '', other: '', event: '', otherEvent: '', session: '', otherSession: '' };
  const slugs: Record<string, string> = {};
  let events: PublicEventsService;

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db!.$queryRaw`SELECT 1 FROM "FeaturedEventRequest" LIMIT 1`;
      available = true;
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - DB unavailable');
      return;
    }
    const org = await db!.organization.create({
      data: { name: `Org ${suffix}`, slug: `org-${suffix}`, status: 'APPROVED' },
    });
    const other = await db!.organization.create({
      data: { name: `Other ${suffix}`, slug: `other-${suffix}`, status: 'APPROVED' },
    });
    ids.org = org.id;
    ids.other = other.id;
    const venue = await db!.venue.create({
      data: {
        organizationId: org.id,
        name: `Hall ${suffix}`,
        city: CITY,
        country: 'United States',
      },
    });
    const faraway = await db!.venue.create({
      data: {
        organizationId: org.id,
        name: `Far ${suffix}`,
        city: `Elsewhere ${suffix}`,
        country: 'India',
      },
    });
    const otherVenue = await db!.venue.create({
      data: {
        organizationId: other.id,
        name: `OV ${suffix}`,
        city: CITY,
        country: 'United States',
      },
    });
    const make = async (
      label: string,
      o: {
        orgId?: string;
        venueId?: string;
        status?: string;
        featured?: [number, number] | null;
        startsInDays?: number;
        sold?: number;
        saleClosed?: boolean;
      } = {},
    ) => {
      const now = Date.now();
      const e = await db!.event.create({
        data: {
          organizationId: o.orgId ?? org.id,
          venueId: o.venueId ?? venue.id,
          title: `${label} ${suffix}`,
          slug: `${label.toLowerCase()}-${suffix}`,
          category: 'Music',
          status: o.status ?? 'PUBLISHED',
          publishedAt: new Date(),
          ...(o.featured
            ? {
                featuredFrom: new Date(now + o.featured[0] * DAY),
                featuredUntil: new Date(now + o.featured[1] * DAY),
              }
            : {}),
        },
      });
      const start = new Date(now + (o.startsInDays ?? 10) * DAY);
      const s = await db!.eventSession.create({
        data: { eventId: e.id, startsAt: start, endsAt: new Date(start.getTime() + 7_200_000) },
      });
      const tt = await db!.ticketType.create({
        data: {
          eventSessionId: s.id,
          name: 'General',
          priceMinor: 5000,
          quantityTotal: 100,
          ...(o.saleClosed ? { salesEndAt: new Date(now - DAY) } : {}),
        },
      });
      await db!.ticketInventory.create({
        data: { ticketTypeId: tt.id, quantityTotal: 100, quantitySold: o.sold ?? 0 },
      });
      slugs[label] = e.slug;
      return { e, s, tt };
    };
    const main = await make('Main', { featured: [-1, 5] });
    ids.event = main.e.id;
    ids.session = main.s.id;
    await make('Expired', { featured: [-10, -1] });
    await make('Future', { featured: [2, 9] });
    await make('Draft', { featured: [-1, 5], status: 'DRAFT' });
    await make('Over', { featured: [-1, 5], startsInDays: -3 });
    await make('SoldOut', { featured: [-1, 5], sold: 100 });
    await make('SalesClosed', { featured: [-1, 5], saleClosed: true });
    await make('Plain');
    await make('Faraway', { featured: [-1, 5], venueId: faraway.id });
    const o = await make('OtherOrg', { orgId: other.id, venueId: otherVenue.id });
    ids.otherEvent = o.e.id;
    ids.otherSession = o.s.id;

    const book = async (
      sessionId: string,
      eventId: string,
      orgId: string,
      tag: string,
      d: {
        status: string;
        source?: string | null;
        currency?: string;
        subtotal: number;
        discount?: number;
        tickets: number;
        ttId?: string;
      },
    ) => {
      const b = await db!.booking.create({
        data: {
          organizationId: orgId,
          eventId,
          eventSessionId: sessionId,
          buyerName: `B ${tag}`,
          buyerEmail: `b-${tag}-${suffix}@test.invalid`,
          status: d.status,
          source: d.source ?? null,
          currency: d.currency ?? 'USD',
          subtotalMinor: d.subtotal,
          discountMinor: d.discount ?? 0,
          totalMinor: d.subtotal - (d.discount ?? 0),
          confirmedAt: d.status === 'CONFIRMED' ? new Date() : null,
          holdExpiresAt: new Date(Date.now() + DAY),
        },
      });
      await db!.bookingItem.create({
        data: {
          bookingId: b.id,
          kind: 'TICKET',
          ticketTypeId: d.ttId,
          quantity: d.tickets,
          unitPriceMinor: d.subtotal / d.tickets,
          lineTotalMinor: d.subtotal,
        },
      });
    };
    const tt = (await db!.ticketType.findFirst({ where: { eventSessionId: ids.session } }))!.id;
    const ott = (await db!.ticketType.findFirst({ where: { eventSessionId: ids.otherSession } }))!
      .id;
    const common = { ttId: tt };
    await book(ids.session, ids.event, ids.org, 'a', {
      ...common,
      status: 'CONFIRMED',
      source: 'qr',
      subtotal: 10000,
      discount: 1000,
      tickets: 2,
    });
    await book(ids.session, ids.event, ids.org, 'b', {
      ...common,
      status: 'CONFIRMED',
      source: 'qr',
      subtotal: 5000,
      tickets: 1,
    });
    await book(ids.session, ids.event, ids.org, 'c', {
      ...common,
      status: 'CANCELLED',
      source: 'qr',
      subtotal: 9000,
      tickets: 3,
    });
    await book(ids.session, ids.event, ids.org, 'd', {
      ...common,
      status: 'PENDING_PAYMENT',
      source: 'whatsapp',
      subtotal: 9000,
      tickets: 3,
    });
    await book(ids.session, ids.event, ids.org, 'e', {
      ...common,
      status: 'CONFIRMED',
      source: 'whatsapp',
      currency: 'INR',
      subtotal: 200000,
      tickets: 4,
    });
    await book(ids.session, ids.event, ids.org, 'f', {
      ...common,
      status: 'CONFIRMED',
      source: null,
      subtotal: 3000,
      tickets: 1,
    });
    await book(ids.otherSession, ids.otherEvent, ids.other, 'g', {
      ttId: ott,
      status: 'CONFIRMED',
      source: 'qr',
      subtotal: 7000,
      tickets: 1,
    });

    events = new PublicEventsService(
      db as never,
      new AdvertisedPriceService(
        { feeRule: { findMany: async () => [] } } as never,
        { get: () => undefined } as never,
      ),
    );
  }, 120_000);

  afterAll(async () => {
    if (!db || !available) return;
    await db.booking.deleteMany({ where: { organizationId: { in: [ids.org, ids.other] } } });
    await db.event.deleteMany({ where: { organizationId: { in: [ids.org, ids.other] } } });
    await db.venue.deleteMany({ where: { organizationId: { in: [ids.org, ids.other] } } });
    await db.organization.deleteMany({ where: { id: { in: [ids.org, ids.other] } } });
    await db.$disconnect();
  }, 120_000);

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      60_000,
    );

  maybe('report: confirmed only, per currency, revenue is subtotal less discount', async () => {
    const raw = await db!.$queryRaw(shareResultsQuery(ids.org, ids.event));
    const rows = shapeShareRows(raw as never);
    const pick = (source: string | null, currency: string) =>
      rows.find((r) => r.source === source && r.currency === currency);
    // qr/USD: the two confirmed sales; the cancelled one (3 tickets, 9000) is not in it.
    expect(pick('qr', 'USD')).toMatchObject({ bookings: 2, tickets: 3, ticketRevenueMinor: 14000 });
    // whatsapp/INR is its own row, never added to USD; the pending whatsapp/USD one is absent.
    expect(pick('whatsapp', 'INR')).toMatchObject({
      bookings: 1,
      tickets: 4,
      ticketRevenueMinor: 200000,
    });
    expect(pick('whatsapp', 'USD')).toBeUndefined();
    expect(pick(null, 'USD')).toMatchObject({ bookings: 1, tickets: 1, ticketRevenueMinor: 3000 });
    expect(rows).toHaveLength(3);
  });

  maybe('report: never includes another organizer, and carries no buyer data', async () => {
    const raw = (await db!.$queryRaw(shareResultsQuery(ids.org))) as Record<string, unknown>[];
    expect(raw.every((r) => r.eventId === ids.event)).toBe(true);
    for (const r of raw) {
      expect(Object.keys(r).sort()).toEqual(
        ['bookings', 'currency', 'eventId', 'eventTitle', 'revenue', 'source', 'tickets'].sort(),
      );
    }
  });

  maybe('the service refuses an event that is not the caller organization', async () => {
    const svc = new MarketingService(
      db as never,
      { assertMember: async () => undefined } as never,
      {} as never,
    );
    await expect(
      svc.shareResults({ id: 'u' } as never, ids.org, ids.otherEvent),
    ).rejects.toMatchObject({
      status: 404,
    });
  });

  maybe(
    'rail: only open-window, published, in-scope events that can still be bought (not sold out, sales open)',
    async () => {
      const out = await events.list({
        page: 1,
        pageSize: 50,
        city: CITY,
        cityCountry: 'United States',
        featured: true,
      } as never);
      const got = out.data.map((e: { slug: string }) => e.slug).sort();
      expect(got).toEqual([slugs.Main]);
    },
  );

  maybe(
    'rail: an on-sale event with sales open but 0 available is excluded, takes no slot, total is honest',
    async () => {
      // The fixture really is "on sale, sales open, nothing left" - not closed, not unpublished.
      const sold = await db!.ticketType.findFirst({
        where: { eventSession: { event: { slug: slugs.SoldOut } } },
        include: { inventory: true },
      });
      expect(sold!.salesEndAt).toBeNull();
      expect(sold!.inventory!.quantitySold).toBe(sold!.inventory!.quantityTotal);
      const detail = await events.getBySlug(slugs.SoldOut);
      expect(detail.sessions[0].ticketTypes[0]).toMatchObject({
        saleState: 'ON_SALE',
        available: 0,
      });
      // SoldOut is newer than Main, so with a page of one it would take the only slot if kept.
      const out = await events.list({
        page: 1,
        pageSize: 1,
        city: CITY,
        cityCountry: 'United States',
        featured: true,
      } as never);
      expect(out.data.map((e: { slug: string }) => e.slug)).toEqual([slugs.Main]);
      expect(out.meta.total).toBe(1);
    },
  );

  maybe('rail: the page size is clamped to 12', async () => {
    const out = await events.list({
      page: 1,
      pageSize: 100,
      city: CITY,
      cityCountry: 'United States',
      featured: true,
    } as never);
    expect(out.meta.pageSize).toBe(12);
  });

  maybe('rail: a visitor in another country does not see it', async () => {
    const out = await events.list({
      page: 1,
      pageSize: 50,
      country: 'India',
      featured: true,
    } as never);
    const got = out.data.map((e: { slug: string }) => e.slug);
    expect(got).toContain(slugs.Faraway);
    expect(got).not.toContain(slugs.Main);
  });

  maybe('without the flag the ordinary list still returns unfeatured events', async () => {
    const out = await events.list({
      page: 1,
      pageSize: 50,
      city: CITY,
      cityCountry: 'United States',
    } as never);
    const got = out.data.map((e: { slug: string }) => e.slug);
    expect(got).toContain(slugs.Plain);
    expect(got).toContain(slugs.Expired);
  });
  maybe("end now on an older approval never ends a later approval's window", async () => {
    const admin = await db!.user.create({
      data: {
        email: `admin2-${suffix}@example.test`,
        passwordHash: 'x',
        fullName: 'Admin',
        roles: ['SUPER_ADMIN'],
      },
    });
    const base = {
      organizationId: ids.org,
      eventId: ids.event,
      status: 'APPROVED' as const,
      requestedByUserId: admin.id,
    };
    const older = await db!.featuredEventRequest.create({
      data: {
        ...base,
        approvedFrom: new Date(Date.now() - DAY),
        approvedUntil: new Date(Date.now() + 5 * DAY),
      },
    });
    const later = await db!.featuredEventRequest.create({
      data: {
        ...base,
        approvedFrom: new Date(Date.now() - DAY / 2),
        approvedUntil: new Date(Date.now() + 20 * DAY),
      },
    });
    // The later approval wrote its window over the older one's.
    await db!.event.update({
      where: { id: ids.event },
      data: { featuredFrom: later.approvedFrom, featuredUntil: later.approvedUntil },
    });
    const svc = new MarketingService(
      db as never,
      { assertMember: async () => undefined } as never,
      { recordInTransaction: async () => undefined, afterCommit: () => undefined } as never,
    );
    try {
      await expect(svc.endNow({ id: admin.id } as never, older.id)).rejects.toMatchObject({
        status: 409,
      });
      const ev = await db!.event.findUnique({ where: { id: ids.event } });
      expect(ev!.featuredUntil!.toISOString()).toBe(later.approvedUntil!.toISOString());
      // The refused claim rolled back: the older request is not marked ended.
      expect(
        (await db!.featuredEventRequest.findUnique({ where: { id: older.id } }))!.endedAt,
      ).toBeNull();
      // A spot that has not started cannot be ended.
      const future = await db!.featuredEventRequest.create({
        data: {
          ...base,
          approvedFrom: new Date(Date.now() + 2 * DAY),
          approvedUntil: new Date(Date.now() + 9 * DAY),
        },
      });
      await expect(svc.endNow({ id: admin.id } as never, future.id)).rejects.toMatchObject({
        status: 400,
      });
    } finally {
      await db!.featuredEventRequest.deleteMany({ where: { requestedByUserId: admin.id } });
      await db!.user.delete({ where: { id: admin.id } });
    }
  });

  maybe(
    'end now: the event leaves the Featured rail at once, is audited, and cannot end twice',
    async () => {
      const admin = await db!.user.create({
        data: {
          email: `admin-${suffix}@example.test`,
          passwordHash: 'x',
          fullName: 'Admin',
          roles: ['SUPER_ADMIN'],
        },
      });
      const req = await db!.featuredEventRequest.create({
        data: {
          organizationId: ids.org,
          eventId: ids.event,
          status: 'APPROVED',
          requestedByUserId: admin.id,
          approvedFrom: new Date(Date.now() - DAY),
          approvedUntil: new Date(Date.now() + 5 * DAY),
        },
      });
      // As approve leaves it: the event carries this request's window.
      await db!.event.update({
        where: { id: ids.event },
        data: { featuredFrom: req.approvedFrom, featuredUntil: req.approvedUntil },
      });
      try {
        const listFeatured = async () =>
          (
            await events.list({
              page: 1,
              pageSize: 50,
              city: CITY,
              cityCountry: 'United States',
              featured: true,
            } as never)
          ).data.map((e: { slug: string }) => e.slug);
        expect(await listFeatured()).toContain(slugs.Main);
        const recorded: unknown[] = [];
        const svc = new MarketingService(
          db as never,
          { assertMember: async () => undefined } as never,
          {
            recordInTransaction: async (_tx: unknown, e: unknown) => void recorded.push(e),
            afterCommit: () => undefined,
          } as never,
        );
        const out = await svc.endNow({ id: admin.id } as never, req.id);
        expect(out.status).toBe('APPROVED');
        expect(await listFeatured()).not.toContain(slugs.Main);
        const row = await db!.featuredEventRequest.findUnique({ where: { id: req.id } });
        expect(row!.endedAt).not.toBeNull();
        expect(row!.endedByUserId).toBe(admin.id);
        expect(recorded).toHaveLength(1);
        expect(recorded[0]).toMatchObject({ action: 'FEATURED_ENDED_EARLY', entityId: req.id });
        await expect(svc.endNow({ id: admin.id } as never, req.id)).rejects.toMatchObject({
          status: 409,
        });
      } finally {
        await db!.featuredEventRequest.deleteMany({ where: { id: req.id } });
        await db!.user.delete({ where: { id: admin.id } });
      }
    },
  );
});
