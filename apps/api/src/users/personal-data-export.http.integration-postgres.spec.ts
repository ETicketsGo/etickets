import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcryptjs';
import { AppModule } from '../app.module';
import { AllExceptionsFilter } from '../common/all-exceptions.filter';
import { EXPORTS_PER_HOUR } from './personal-data-export.service';

/**
 * integration-real-postgres, whole app over HTTP: GET /users/me/data-export.
 *
 *  - no token -> 401
 *  - the file is an attachment, never cached, and holds the caller's sections
 *  - nothing secret is in it: no password hash, ticket serial or nonce, push token, consent IP,
 *    refund reason, support metadata, or the name typed onto a ticket for somebody else
 *  - another account's booking, device and support request never appear
 *  - each export is audited (who and when, no content), and the fourth in an hour is a 429
 *
 * Skips (never fabricates a pass) without a database.
 */
function loadDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const p of ['../../../../.env', '../../../../../.env']) {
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

describe('integration-real-postgres: download my data', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let app: INestApplication | undefined;
  let base = '';
  let available = false;

  const suffix = `data-export-${Date.now()}`;
  let orgId = '';
  let meId = '';
  let otherId = '';
  let meToken = '';

  // Distinctive values that must never appear in the caller's file.
  const SECRET_SERIAL = `SERIAL-SECRET-${suffix}`;
  const SECRET_NONCE = `NONCE-SECRET-${suffix}`;
  const PUSH_TOKEN = `ExponentPushToken[SECRET-${suffix}]`;
  const CONSENT_IP = '203.0.113.77';
  const REFUND_REASON = `REFUND-REASON-INTERNAL-${suffix}`;
  const FRIEND_NAME = `Friend Name ${suffix}`;
  const OTHER_EVENT = `Other Person Event ${suffix}`;
  const OTHER_SUPPORT = `Other person support ${suffix}`;

  async function http(method: string, path: string, token?: string) {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, headers: res.headers, text, json };
  }

  const login = async (email: string) => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    const body: any = await res.json();
    expect(res.status).toBeLessThan(300);
    return (body.data ?? body).accessToken as string;
  };

  async function seedBooking(opts: {
    userId: string;
    email: string;
    title: string;
    status: string;
    serial: string;
    nonce: string;
    holderName?: string;
  }) {
    const venue = await db!.venue.create({
      data: { organizationId: orgId, name: `Hall ${opts.title}`, city: 'Pune', country: 'India' },
    });
    const event = await db!.event.create({
      data: {
        organizationId: orgId,
        venueId: venue.id,
        title: opts.title,
        slug: `${opts.serial.toLowerCase()}`,
        category: 'MUSIC',
        status: 'PUBLISHED',
      },
    });
    const startsAt = new Date(Date.now() + 5 * 86_400_000);
    const session = await db!.eventSession.create({
      data: { eventId: event.id, startsAt, endsAt: new Date(startsAt.getTime() + 7_200_000) },
    });
    const tt = await db!.ticketType.create({
      data: {
        eventSessionId: session.id,
        name: 'Gold',
        priceMinor: 50000,
        currency: 'INR',
        quantityTotal: 10,
        inventory: { create: { quantityTotal: 10 } },
      },
    });
    return db!.booking.create({
      data: {
        organizationId: orgId,
        eventId: event.id,
        eventSessionId: session.id,
        userId: opts.userId,
        buyerName: 'Buyer',
        buyerEmail: opts.email,
        status: opts.status,
        currency: 'INR',
        subtotalMinor: 50000,
        totalMinor: 50000,
        holdExpiresAt: new Date(),
        confirmedAt: new Date(),
        tickets: {
          create: {
            ticketTypeId: tt.id,
            eventSessionId: session.id,
            organizationId: orgId,
            serial: opts.serial,
            nonce: opts.nonce,
            holderName: opts.holderName,
          },
        },
      },
    });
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

    const hash = await bcrypt.hash(PASSWORD, 10);
    const me = await db!.user.create({
      data: {
        email: `me-${suffix}@test.invalid`,
        fullName: 'Export Me',
        passwordHash: hash,
        roles: ['CUSTOMER'],
        locale: 'en',
        emailVerifiedAt: new Date(),
      },
    });
    const other = await db!.user.create({
      data: {
        email: `other-${suffix}@test.invalid`,
        fullName: 'Someone Else',
        passwordHash: hash,
        roles: ['CUSTOMER'],
      },
    });
    meId = me.id;
    otherId = other.id;
    const org = await db!.organization.create({
      data: {
        name: `Export Org ${suffix}`,
        slug: `export-org-${suffix}`,
        status: 'APPROVED',
        contactEmail: `box-${suffix}@test.invalid`,
      },
    });
    orgId = org.id;

    const mine = await seedBooking({
      userId: meId,
      email: me.email,
      title: `My Event ${suffix}`,
      status: 'PARTIALLY_REFUNDED',
      serial: SECRET_SERIAL,
      nonce: SECRET_NONCE,
      holderName: FRIEND_NAME,
    });
    await db!.refund.create({
      data: {
        bookingId: mine.id,
        organizationId: orgId,
        amountMinor: 10000,
        status: 'COMPLETED',
        reason: REFUND_REASON,
      },
    });
    await seedBooking({
      userId: otherId,
      email: other.email,
      title: OTHER_EVENT,
      status: 'CONFIRMED',
      serial: `OTHER-SERIAL-${suffix}`,
      nonce: `OTHER-NONCE-${suffix}`,
    });
    await db!.userDevice.create({
      data: { userId: meId, token: PUSH_TOKEN, platform: 'android' },
    });
    await db!.userDevice.create({
      data: { userId: otherId, token: `${PUSH_TOKEN}-other`, platform: 'ios' },
    });
    await db!.feedback.create({
      data: {
        userId: meId,
        kind: 'CONTACT',
        message: 'My own question',
        metadata: { userAgent: 'secret-agent' },
      },
    });
    await db!.feedback.create({
      data: { userId: otherId, kind: 'CONTACT', message: OTHER_SUPPORT },
    });
    await db!.marketingConsent.create({
      data: {
        userId: meId,
        email: me.email,
        channel: 'email',
        granted: true,
        source: 'signup',
        ipAddress: CONSENT_IP,
        userAgent: 'consent-agent',
      },
    });

    meToken = await login(me.email);
  }, 180_000);

  afterAll(async () => {
    if (db && available) {
      const ids = [meId, otherId].filter(Boolean);
      const where = { booking: { organizationId: orgId } };
      await db.refund.deleteMany({ where: { organizationId: orgId } });
      await db.ticket.deleteMany({ where });
      await db.booking.deleteMany({ where: { organizationId: orgId } });
      const events = { event: { organizationId: orgId } };
      await db.ticketInventory.deleteMany({ where: { ticketType: { eventSession: events } } });
      await db.ticketType.deleteMany({ where: { eventSession: events } });
      await db.eventSession.deleteMany({ where: events });
      await db.event.deleteMany({ where: { organizationId: orgId } });
      await db.venue.deleteMany({ where: { organizationId: orgId } });
      await db.organization.deleteMany({ where: { id: orgId } });
      await db.auditLog.deleteMany({ where: { actorUserId: { in: ids } } });
      await db.feedback.deleteMany({ where: { userId: { in: ids } } });
      await db.marketingConsent.deleteMany({ where: { userId: { in: ids } } });
      await db.userDevice.deleteMany({ where: { userId: { in: ids } } });
      await db.refreshToken.deleteMany({ where: { userId: { in: ids } } });
      await db.user.deleteMany({ where: { id: { in: ids } } });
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

  maybe('refuses a request with no token (401)', async () => {
    const r = await http('GET', '/users/me/data-export');
    expect(r.status).toBe(401);
  });

  maybe('sends only the caller data, as an uncached attachment, with nothing secret', async () => {
    const r = await http('GET', '/users/me/data-export', meToken);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('content-disposition')).toMatch(
      /^attachment; filename="eticketsgo-my-data-\d{4}-\d{2}-\d{2}\.json"$/,
    );
    expect(r.headers.get('content-type')).toMatch(/^application\/json/);

    const file = r.json;
    // The raw file, not the `{ data }` envelope.
    expect(file.data).toBeUndefined();
    expect(file.profile).toMatchObject({
      fullName: 'Export Me',
      email: `me-${suffix}@test.invalid`,
      emailVerified: true,
      locale: 'en',
    });
    expect(file.bookings.items).toHaveLength(1);
    expect(file.bookings.items[0]).toMatchObject({
      event: `My Event ${suffix}`,
      status: 'PARTIALLY_REFUNDED',
      madeAs: 'ACCOUNT',
      tickets: [{ ticketType: 'Gold', seat: null, status: 'ACTIVE' }],
      refunds: [{ amountMinor: 10000, status: 'COMPLETED' }],
    });
    expect(file.devices.items).toEqual([{ platform: 'android', registeredAt: expect.any(String) }]);
    expect(file.supportAndFeedback.items).toHaveLength(1);
    expect(file.supportAndFeedback.items[0].message).toBe('My own question');
    expect(file.consents.marketing.items).toHaveLength(1);

    // Excluded, as values anywhere in the file.
    for (const secret of [
      SECRET_SERIAL,
      SECRET_NONCE,
      PUSH_TOKEN,
      CONSENT_IP,
      'consent-agent',
      'secret-agent',
      REFUND_REASON,
      FRIEND_NAME,
      OTHER_EVENT,
      OTHER_SUPPORT,
      `other-${suffix}`,
      '$2a$',
      '$2b$',
    ]) {
      expect({ secret, present: r.text.includes(secret) }).toEqual({ secret, present: false });
    }
    // Excluded, as keys anywhere in the file.
    for (const key of ['passwordHash', 'serial', 'nonce', 'token', 'ipAddress', 'metadata']) {
      expect({ key, present: r.text.includes(`"${key}"`) }).toEqual({ key, present: false });
    }

    // Audited: who and when, never the content.
    const audits = await db!.auditLog.findMany({
      where: { actorUserId: meId, action: 'USER_DATA_EXPORTED' },
    });
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(audits[0].metadata)).not.toContain('Export Me');
  });

  maybe(`refuses the export after ${EXPORTS_PER_HOUR} in an hour (429)`, async () => {
    const already = await db!.auditLog.count({
      where: { actorUserId: meId, action: 'USER_DATA_EXPORTED' },
    });
    for (let i = already; i < EXPORTS_PER_HOUR; i += 1) {
      expect((await http('GET', '/users/me/data-export', meToken)).status).toBe(200);
    }
    const r = await http('GET', '/users/me/data-export', meToken);
    expect(r.status).toBe(429);
    expect(r.json?.error?.code ?? r.json?.code).toBe('RATE_LIMITED');
    expect(r.headers.get('content-disposition')).toBeNull();
  });
});
