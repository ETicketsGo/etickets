import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcryptjs';
import { AppModule } from '../../app.module';
import { AllExceptionsFilter } from '../../common/all-exceptions.filter';
import { hashGuestAccessToken } from '../../bookings/guest-access';

/**
 * integration-real-postgres, whole app over HTTP: an online event's join link (EVT-07).
 *
 *  - the organizer's owner sets it (https only) and reads it back; an owner of ANOTHER
 *    organization can neither read nor change it; an in-person event refuses one
 *  - the public event page and list never contain it
 *  - a CONFIRMED holder sees it on GET /bookings/:id, and so does a PARTIALLY_REFUNDED holder
 *    with a ticket left; REFUNDED and CANCELLED holders do not; another account is refused
 *  - a guest sees it through their emailed access link
 *  - a changed link is what holders see next
 *
 * Skips (never fabricates a pass) without a database.
 */
function loadDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const p of ['../../../../../.env', '../../../../../../.env']) {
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

const PASSWORD = 'Vermilion-Lantern-4821!';

describe('integration-real-postgres: online event join link', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let app: INestApplication | undefined;
  let base = '';
  let available = false;

  const suffix = `join-link-${Date.now()}`;
  const LINK = `https://meet.example.org/j/${suffix}`;
  const NEW_LINK = `https://meet.example.org/j/${suffix}-moved`;
  const GUEST_TOKEN = `guest-access-${suffix}-${'x'.repeat(24)}`;
  const orgIds: string[] = [];
  const userIds: string[] = [];
  const tokens: Record<string, string> = {};
  const bookings: Record<string, string> = {};
  let onlineEventId = '';
  let onlineSlug = '';
  let inPersonEventId = '';

  async function http(method: string, path: string, token?: string, body?: unknown) {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, text, json: json?.data ?? json };
  }

  async function user(label: string, roles: string[] = ['CUSTOMER']) {
    const hash = await bcrypt.hash(PASSWORD, 10);
    const u = await db!.user.create({
      data: {
        email: `${label}-${suffix}@test.invalid`,
        fullName: label,
        passwordHash: hash,
        roles,
      },
    });
    userIds.push(u.id);
    const r = await http('POST', '/auth/login', undefined, { email: u.email, password: PASSWORD });
    expect(r.status).toBeLessThan(300);
    tokens[label] = r.json.accessToken;
    return u;
  }

  async function org(label: string, ownerId: string) {
    const o = await db!.organization.create({
      data: {
        name: `Join ${label} ${suffix}`,
        slug: `join-${label}-${suffix}`,
        status: 'APPROVED',
        contactEmail: `box-${label}-${suffix}@test.invalid`,
      },
    });
    orgIds.push(o.id);
    await db!.organizationMember.create({
      data: { organizationId: o.id, userId: ownerId, role: 'ORGANIZER_OWNER', status: 'ACTIVE' },
    });
    return o.id;
  }

  async function event(orgId: string, label: string, mode: string) {
    const venue = await db!.venue.create({
      data: { organizationId: orgId, name: `Online ${label}`, city: 'Online', country: 'India' },
    });
    const e = await db!.event.create({
      data: {
        organizationId: orgId,
        venueId: venue.id,
        title: `Join ${label} ${suffix}`,
        slug: `join-${label.toLowerCase()}-${suffix}`,
        category: 'Workshop',
        status: 'PUBLISHED',
        publishedAt: new Date(),
        attendanceMode: mode,
      },
    });
    const startsAt = new Date(Date.now() + 5 * 86_400_000);
    const session = await db!.eventSession.create({
      data: { eventId: e.id, startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000) },
    });
    const tt = await db!.ticketType.create({
      data: {
        eventSessionId: session.id,
        name: 'General',
        priceMinor: 50000,
        currency: 'INR',
        quantityTotal: 100,
        inventory: { create: { quantityTotal: 100 } },
      },
    });
    return { id: e.id, slug: e.slug, sessionId: session.id, ticketTypeId: tt.id, orgId };
  }

  async function booking(
    ev: { id: string; sessionId: string; ticketTypeId: string; orgId: string },
    label: string,
    userId: string | null,
    status: string,
    ticketStatuses: string[],
  ) {
    const b = await db!.booking.create({
      data: {
        organizationId: ev.orgId,
        eventId: ev.id,
        eventSessionId: ev.sessionId,
        userId,
        reference: `JL-${label}-${suffix}`.toUpperCase().slice(0, 60),
        buyerName: label,
        buyerEmail: `${label}-${suffix}@test.invalid`,
        status,
        currency: 'INR',
        subtotalMinor: 50000,
        totalMinor: 50000,
        holdExpiresAt: new Date(),
        confirmedAt: new Date(),
        tickets: {
          create: ticketStatuses.map((s, i) => ({
            ticketTypeId: ev.ticketTypeId,
            eventSessionId: ev.sessionId,
            organizationId: ev.orgId,
            serial: `JL-${label}-${i}-${suffix}`,
            nonce: `n-${label}-${i}-${suffix}`,
            status: s,
          })),
        },
      },
    });
    bookings[label] = b.id;
    return b.id;
  }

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
    process.env.THROTTLE_LIMIT = '5000';
    process.env.AUTH_THROTTLE_LIMIT = '5000';

    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

    const ownerA = await user('ownera', ['ORGANIZER_OWNER']);
    const ownerB = await user('ownerb', ['ORGANIZER_OWNER']);
    const holder = await user('holder');
    const partial = await user('partial');
    const refunded = await user('refunded');
    const cancelled = await user('cancelled');
    await user('stranger');

    const orgA = await org('a', ownerA.id);
    await org('b', ownerB.id);
    const online = await event(orgA, 'Online', 'ONLINE');
    const inPerson = await event(orgA, 'Hall', 'IN_PERSON');
    onlineEventId = online.id;
    onlineSlug = online.slug;
    inPersonEventId = inPerson.id;

    await booking(online, 'holder', holder.id, 'CONFIRMED', ['ACTIVE']);
    await booking(online, 'partial', partial.id, 'PARTIALLY_REFUNDED', ['ACTIVE', 'REFUNDED']);
    await booking(online, 'refunded', refunded.id, 'REFUNDED', ['REFUNDED']);
    await booking(online, 'cancelled', cancelled.id, 'CANCELLED', ['CANCELLED']);
    const guestId = await booking(online, 'guest', null, 'CONFIRMED', ['ACTIVE']);
    await db!.guestBookingAccess.create({
      data: {
        bookingId: guestId,
        tokenHash: hashGuestAccessToken(GUEST_TOKEN),
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
  }, 240_000);

  afterAll(async () => {
    if (db && available) {
      const where = { booking: { organizationId: { in: orgIds } } };
      await db.guestBookingAccess.deleteMany({ where });
      await db.ticket.deleteMany({ where });
      await db.booking.deleteMany({ where: { organizationId: { in: orgIds } } });
      const events = { event: { organizationId: { in: orgIds } } };
      await db.eventOnlineAccess.deleteMany({ where: events });
      await db.ticketInventory.deleteMany({ where: { ticketType: { eventSession: events } } });
      await db.ticketType.deleteMany({ where: { eventSession: events } });
      await db.eventSession.deleteMany({ where: events });
      await db.event.deleteMany({ where: { organizationId: { in: orgIds } } });
      await db.venue.deleteMany({ where: { organizationId: { in: orgIds } } });
      await db.auditLog.deleteMany({
        where: { OR: [{ organizationId: { in: orgIds } }, { actorUserId: { in: userIds } }] },
      });
      await db.organizationMember.deleteMany({ where: { organizationId: { in: orgIds } } });
      await db.organization.deleteMany({ where: { id: { in: orgIds } } });
      await db.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
      await db.user.deleteMany({ where: { id: { in: userIds } } });
      await db.$disconnect();
    }
    if (app) await app.close();
  }, 120_000);

  const maybe = (name: string, fn: () => Promise<void>, timeout = 60_000) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      timeout,
    );

  const path = () => `/events/${onlineEventId}/online-access`;

  maybe('the owner sets an https link; http and in-person events are refused', async () => {
    const http1 = await http('PUT', path(), tokens.ownera, {
      joinUrl: 'http://meet.example.org/x',
    });
    expect(http1.status).toBe(400);
    const js = await http('PUT', path(), tokens.ownera, { joinUrl: 'javascript:alert(1)' });
    expect(js.status).toBe(400);
    const hall = await http('PUT', `/events/${inPersonEventId}/online-access`, tokens.ownera, {
      joinUrl: LINK,
    });
    expect(hall.status).toBe(400);

    const ok = await http('PUT', path(), tokens.ownera, {
      joinUrl: LINK,
      instructions: 'Passcode 4821',
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ joinUrl: LINK, instructions: 'Passcode 4821' });
    const read = await http('GET', path(), tokens.ownera);
    expect(read.json).toMatchObject({ attendanceMode: 'ONLINE', joinUrl: LINK });

    // Audited without the link itself.
    const audit = await db!.auditLog.findFirst({
      where: { entityId: onlineEventId, action: 'EVENT_ONLINE_ACCESS_UPDATED' },
    });
    expect(audit).not.toBeNull();
    expect(JSON.stringify(audit)).not.toContain(LINK);
  });

  maybe('an owner of another organization can neither read nor change it', async () => {
    const read = await http('GET', path(), tokens.ownerb);
    expect([403, 404]).toContain(read.status);
    expect(read.text).not.toContain(LINK);
    const write = await http('PUT', path(), tokens.ownerb, { joinUrl: NEW_LINK });
    expect([403, 404]).toContain(write.status);
    const customer = await http('GET', path(), tokens.holder);
    expect([403, 404]).toContain(customer.status);
    expect(customer.text).not.toContain(LINK);
    const row = await db!.eventOnlineAccess.findUnique({ where: { eventId: onlineEventId } });
    expect(row?.joinUrl).toBe(LINK);
  });

  maybe('the public event page and list never contain it', async () => {
    const page = await http('GET', `/public/events/${onlineSlug}`);
    expect(page.status).toBe(200);
    expect(page.text).not.toContain(LINK);
    expect(page.text).not.toContain('meet.example.org');
    const list = await http('GET', '/public/events?pageSize=100');
    expect(list.status).toBe(200);
    expect(list.text).not.toContain('meet.example.org');
  });

  maybe('a confirmed holder, and a partly refunded one with a ticket left, see it', async () => {
    const confirmed = await http('GET', `/bookings/${bookings.holder}`, tokens.holder);
    expect(confirmed.status).toBe(200);
    expect(confirmed.json.onlineAccess).toEqual({ joinUrl: LINK, instructions: 'Passcode 4821' });
    const partial = await http('GET', `/bookings/${bookings.partial}`, tokens.partial);
    expect(partial.json.onlineAccess).toEqual({ joinUrl: LINK, instructions: 'Passcode 4821' });
  });

  maybe('refunded and cancelled holders do not; another account is refused', async () => {
    const refunded = await http('GET', `/bookings/${bookings.refunded}`, tokens.refunded);
    expect(refunded.status).toBe(200);
    expect(refunded.json.onlineAccess).toBeNull();
    expect(refunded.text).not.toContain(LINK);
    const cancelled = await http('GET', `/bookings/${bookings.cancelled}`, tokens.cancelled);
    expect(cancelled.json.onlineAccess).toBeNull();
    expect(cancelled.text).not.toContain(LINK);
    const stranger = await http('GET', `/bookings/${bookings.holder}`, tokens.stranger);
    expect(stranger.status).toBe(403);
    expect(stranger.text).not.toContain(LINK);
  });

  maybe('a guest sees it through their access link; a wrong link sees nothing', async () => {
    const guest = await http('GET', `/bookings/guest/access/${GUEST_TOKEN}`);
    expect(guest.status).toBe(200);
    expect(guest.json.onlineAccess).toEqual({ joinUrl: LINK, instructions: 'Passcode 4821' });
    const wrong = await http('GET', `/bookings/guest/access/${GUEST_TOKEN}nope`);
    expect(wrong.status).toBe(404);
    expect(wrong.text).not.toContain(LINK);
  });

  maybe('a changed link is what holders see next; removing it hides it', async () => {
    expect((await http('PUT', path(), tokens.ownera, { joinUrl: NEW_LINK })).status).toBe(200);
    const after = await http('GET', `/bookings/${bookings.holder}`, tokens.holder);
    expect(after.json.onlineAccess).toEqual({ joinUrl: NEW_LINK, instructions: null });
    expect((await http('PUT', path(), tokens.ownera, { joinUrl: null })).status).toBe(200);
    const gone = await http('GET', `/bookings/${bookings.holder}`, tokens.holder);
    expect(gone.json.onlineAccess).toBeNull();
  });
});
