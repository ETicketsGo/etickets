import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { AdminPermission } from '@eticketsgo/shared-types';

/**
 * integration-real-postgres - event lifecycle: admin notices, delete becomes archive, history.
 *
 * Through HTTP on the real application, so the guards, the DI wiring (the notice service reaching
 * EventsService and ShowsService), the admin audience and the notification rows are the real
 * ones. Every fixture carries this run's suffix and is deleted afterwards.
 *
 * What it proves, per the owner's brief (2026-12-13, after an approved event was hard-deleted on
 * PROD with nobody told):
 *  - each organizer action on a reviewed event pages each admin exactly once (one in-app row,
 *    one email row), with the schedule in the venue's zone, who acted and in what role, the
 *    statuses and the reason;
 *  - a retry pages nobody again (intent key), and a never-submitted draft pages nobody at all;
 *  - "delete" archives anything a reviewer has seen and deletes only a fresh draft;
 *  - the admin history reads the event's own rows and its dates', oldest first, with roles, and
 *    is closed to organizers and to staff without the audit capability.
 *
 * Skips (never fabricates a pass) when no database is reachable.
 */
function loadEnvValue(key: string): string | undefined {
  if (process.env[key]) return process.env[key];
  for (const p of ['../../../.env', '../../../../.env']) {
    try {
      const m = readFileSync(resolve(__dirname, p), 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'));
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
const HOUR = 3_600_000;

describe('integration-real-postgres: event lifecycle notices, archive and history', () => {
  const url = loadEnvValue('DATABASE_URL');
  let db: Client | undefined;
  let app: INestApplication | undefined;
  let base = '';
  let available = false;
  const savedEnv = { ...process.env };
  const suffix = `evlife-${Date.now()}`;
  const ids: Record<string, string> = {};
  const tokens: Record<string, string> = {};
  let orgId = '';
  const venues: Record<'IN' | 'US', string> = { IN: '', US: '' };

  async function http(method: string, path: string, token?: string, body?: unknown) {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const json = (await res.json().catch(() => null)) as any;
    return { status: res.status, json: json?.data ?? json };
  }

  /** A reviewed (published) or draft event with dates, written directly. */
  async function makeEvent(
    label: string,
    opts: {
      status?: string;
      market?: 'IN' | 'US';
      dates?: Date[];
      published?: boolean;
    } = {},
  ) {
    const status = opts.status ?? 'PUBLISHED';
    const event = await db!.event.create({
      data: {
        organizationId: orgId,
        venueId: venues[opts.market ?? 'IN'],
        title: `${label} ${suffix}`,
        slug: `${label.toLowerCase().replace(/\W+/g, '-')}-${suffix}`,
        category: 'Workshop',
        status,
        publishedAt: opts.published === false || status === 'DRAFT' ? null : new Date(),
      },
    });
    const dates = opts.dates ?? [new Date(Date.now() + 10 * DAY)];
    const sessions = [];
    for (const startsAt of dates) {
      sessions.push(
        await db!.eventSession.create({
          data: { eventId: event.id, startsAt, endsAt: new Date(startsAt.getTime() + 2 * HOUR) },
        }),
      );
    }
    return { id: event.id as string, sessions: sessions.map((s) => s.id as string) };
  }

  /** The lifecycle notices one admin holds for an event, by channel. */
  async function notices(eventId: string, userId = ids.reviewer) {
    const rows = await db!.notification.findMany({
      where: {
        userId,
        type: 'EVENT_LIFECYCLE_CHANGED',
        payload: { path: ['eventId'], equals: eventId },
      },
      orderBy: { createdAt: 'asc' },
    });
    return rows as { channel: string; payload: Record<string, unknown> }[];
  }
  const inApp = async (eventId: string) =>
    (await notices(eventId)).filter((n) => n.channel === 'in_app');

  beforeAll(async () => {
    if (!url) {
      console.warn('[integration-real-postgres] SKIPPED -- no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db!.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      console.warn('[integration-real-postgres] SKIPPED -- DB unavailable');
      return;
    }
    process.env.DATABASE_URL = url;
    process.env.APP_ENV = 'LOCAL';
    process.env.ADMIN_WEB_URL = 'https://admin.example.test';
    process.env.ORGANIZER_WEB_URL = 'https://organizer.example.test';
    process.env.THROTTLE_LIMIT = '100000';
    process.env.AUTH_THROTTLE_LIMIT = '100000';
    process.env.JWT_ACCESS_SECRET ??= 'test-access-secret-for-evlife-spec-0123456789abcdef';
    process.env.JWT_REFRESH_SECRET ??= 'test-refresh-secret-for-evlife-spec-0123456789';
    process.env.QR_SIGNING_SECRET ??= 'test-qr-secret-for-evlife-spec-0123456789';
    process.env.PAYMENT_WEBHOOK_SECRET ??= 'test-webhook-secret-for-evlife-spec-0123456789';

    // Imported after the environment is set: the configuration is validated on import.
    const { AppModule } = await import('../app.module');
    const { AllExceptionsFilter } = await import('../common/all-exceptions.filter');
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const jwt = new JwtService({
      secret: app.get(ConfigService).getOrThrow<string>('JWT_ACCESS_SECRET'),
    });

    const make = async (key: string, fullName: string, roles: string[], grants: string[] = []) => {
      const user = await db!.user.create({
        data: { email: `${key}-${suffix}@test.invalid`, fullName, passwordHash: 'x', roles },
      });
      for (const permission of grants) {
        await db!.adminGrant.create({ data: { userId: user.id, permission } });
      }
      ids[key] = user.id;
      tokens[key] = jwt.sign(
        { sub: user.id, email: user.email, name: fullName, roles },
        { expiresIn: '30m' },
      );
    };
    await make('owner', 'Lakshmi Prasanna', ['ORGANIZER_OWNER']);
    await make('manager', 'Ravi Teja', ['ORGANIZER_MANAGER']);
    await make(
      'reviewer',
      'Asha Reviewer',
      ['ADMIN'],
      [AdminPermission.EVENT_REVIEW, AdminPermission.AUDIT_READ],
    );
    await make('noaudit', 'Ben Moderator', ['ADMIN'], [AdminPermission.EVENT_REVIEW]);
    await make('super', 'Sam Super', ['ADMIN', 'SUPER_ADMIN']);

    /*
      The audience is still the real query (active ADMIN or SUPER_ADMIN), narrowed afterwards to
      the staff this suite made. Without it every notice also pages every other suite's admins,
      and those rows stay PENDING and due: the global sweep takes the oldest 500, so a few hundred
      of them pushed the notification suites' own rows out of the sweep in CI.
    */
    const { AdminAudienceService } = await import('../notifications/admin-audience.service');
    const audience = app.get(AdminAudienceService);
    const realAdmins = audience.admins.bind(audience);
    const ours = () => new Set(Object.values(ids));
    jest
      .spyOn(audience, 'admins')
      .mockImplementation(async () => (await realAdmins()).filter((a) => ours().has(a.id)));

    const org = await db!.organization.create({
      data: {
        name: `Kalastudio ${suffix}`,
        slug: `kalastudio-${suffix}`,
        status: 'APPROVED',
        registeredCountry: 'India',
      },
    });
    orgId = org.id;
    for (const [userId, role] of [
      [ids.owner, 'ORGANIZER_OWNER'],
      [ids.manager, 'ORGANIZER_MANAGER'],
    ]) {
      await db!.organizationMember.create({
        data: { organizationId: orgId, userId, role, status: 'ACTIVE' },
      });
    }
    venues.IN = (
      await db!.venue.create({
        data: {
          organizationId: orgId,
          name: 'Siddhartha Hall',
          city: 'Vijayawada',
          country: 'IN',
          timezone: 'Asia/Kolkata',
        },
      })
    ).id;
    venues.US = (
      await db!.venue.create({
        data: {
          organizationId: orgId,
          name: 'Hudson Loft',
          city: 'New York',
          country: 'US',
          timezone: 'America/New_York',
        },
      })
    ).id;
  }, 180_000);

  afterAll(async () => {
    if (db && available) {
      const userIds = Object.values(ids);
      await db.notification
        .deleteMany({
          where: {
            OR: [
              { userId: { in: userIds } },
              { payload: { path: ['organizationId'], equals: orgId } },
            ],
          },
        })
        .catch(() => undefined);
      await db.auditLog.deleteMany({
        where: { OR: [{ organizationId: orgId }, { actorUserId: { in: userIds } }] },
      });
      await db.outboxEvent
        ?.deleteMany?.({ where: { payload: { path: ['organizationId'], equals: orgId } } })
        .catch(() => undefined);
      await db.eventSession.deleteMany({ where: { event: { organizationId: orgId } } });
      await db.event.deleteMany({ where: { organizationId: orgId } });
      await db.venue.deleteMany({ where: { organizationId: orgId } });
      await db.organizationMember.deleteMany({ where: { organizationId: orgId } });
      await db.organization.deleteMany({ where: { id: orgId } }).catch(() => undefined);
      await db.adminGrant.deleteMany({ where: { userId: { in: userIds } } });
      await db.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => undefined);
      await db.$disconnect();
    }
    if (app) await app.close();
    process.env = savedEnv;
  }, 120_000);

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      120_000,
    );

  // ── Delete becomes archive ─────────────────────────────────────────────────────────

  maybe('deleting an approved, published event archives it and pages each admin once', async () => {
    const ev = await makeEvent('Pipecleaners Workshop', {
      dates: [new Date('2027-01-16T05:30:00.000Z'), new Date('2027-01-23T05:30:00.000Z')],
    });
    await db!.auditLog.create({
      data: {
        action: 'EVENT_APPROVED',
        entityType: 'Event',
        entityId: ev.id,
        organizationId: orgId,
        actorUserId: ids.reviewer,
      },
    });

    const r = await http('DELETE', `/events/${ev.id}`, tokens.owner, {
      reason: 'Moving the workshop to a bigger hall',
    });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, outcome: 'ARCHIVED', eventId: ev.id });

    const row = await db!.event.findUnique({ where: { id: ev.id } });
    expect(row).toMatchObject({
      status: 'ARCHIVED',
      archivedByUserId: ids.owner,
      archiveReason: 'Moving the workshop to a bigger hall',
    });
    expect(row.archivedAt).toBeInstanceOf(Date);
    const audit = await db!.auditLog.findMany({
      where: { entityType: 'Event', entityId: ev.id, action: 'EVENT_ARCHIVED' },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata).toMatchObject({ from: 'PUBLISHED', via: 'DELETE' });

    const rows = await notices(ev.id);
    // One row per channel: the in-app inbox and the email (and push, where the admin has it).
    const channels = rows.map((n) => n.channel);
    expect(new Set(channels).size).toBe(channels.length);
    expect(channels).toEqual(expect.arrayContaining(['email', 'in_app']));
    const p = rows[0].payload;
    expect(p).toMatchObject({
      action: 'ARCHIVED',
      eventTitle: `Pipecleaners Workshop ${suffix}`,
      organizationName: `Kalastudio ${suffix}`,
      previousStatus: 'PUBLISHED',
      newStatus: 'ARCHIVED',
      actorName: 'Lakshmi Prasanna',
      actorRole: 'ORGANIZER_OWNER',
      reason: 'Moving the workshop to a bigger hall',
      timeZone: 'Asia/Kolkata',
      sessionCount: 2,
      link: `https://admin.example.test/admin/events/${ev.id}`,
    });
    expect(p.schedule).toEqual([
      { startsAt: '2027-01-16T05:30:00.000Z', endsAt: '2027-01-16T07:30:00.000Z' },
      { startsAt: '2027-01-23T05:30:00.000Z', endsAt: '2027-01-23T07:30:00.000Z' },
    ]);
    // The other admin is paged too: the audience is every active admin.
    expect((await notices(ev.id, ids.noaudit)).length).toBe(rows.length);

    // Gone from the organizer's list, still on the admin list's Archived tab.
    const list = await http('GET', `/events?organizationId=${orgId}`, tokens.owner);
    expect(list.status).toBe(200);
    expect((list.json as { id: string }[]).some((e) => e.id === ev.id)).toBe(false);
    const admin = await http('GET', `/admin/events?status=ARCHIVED&q=${suffix}`, tokens.reviewer);
    expect(admin.status).toBe(200);
    expect(JSON.stringify(admin.json)).toContain(ev.id);
    // Not on the storefront.
    const pub = await http('GET', `/public/events/${`pipecleaners-workshop-${suffix}`}`);
    expect(pub.status).toBe(404);

    // A retry: the same answer, no second audit row, nobody paged again.
    const again = await http('DELETE', `/events/${ev.id}`, tokens.owner, { reason: 'again' });
    expect(again.status).toBe(200);
    expect(again.json.outcome).toBe('ARCHIVED');
    expect(await db!.auditLog.count({ where: { entityId: ev.id, action: 'EVENT_ARCHIVED' } })).toBe(
      1,
    );
    expect((await notices(ev.id)).length).toBe(rows.length);
  });

  maybe('a fresh draft nobody has seen is deleted outright, and nobody is paged', async () => {
    const ev = await makeEvent('Scratch Draft', { status: 'DRAFT' });
    await db!.auditLog.create({
      data: {
        action: 'EVENT_CREATED',
        entityType: 'Event',
        entityId: ev.id,
        organizationId: orgId,
        actorUserId: ids.owner,
      },
    });
    const detail = await http('GET', `/events/${ev.id}`, tokens.owner);
    expect(detail.json.removal).toBe('DELETE');

    const r = await http('DELETE', `/events/${ev.id}`, tokens.owner, {});
    expect(r.status).toBe(200);
    expect(r.json.outcome).toBe('DELETED');
    expect(await db!.event.findUnique({ where: { id: ev.id } })).toBeNull();
    expect(await db!.auditLog.count({ where: { entityId: ev.id, action: 'EVENT_DELETED' } })).toBe(
      1,
    );
    expect(await notices(ev.id)).toHaveLength(0);
  });

  maybe('a draft that was submitted and turned down is archived, not deleted', async () => {
    const ev = await makeEvent('Rejected Draft', { status: 'DRAFT' });
    await db!.auditLog.create({
      data: {
        action: 'EVENT_REJECTED',
        entityType: 'Event',
        entityId: ev.id,
        organizationId: orgId,
        actorUserId: ids.reviewer,
      },
    });
    const detail = await http('GET', `/events/${ev.id}`, tokens.owner);
    expect(detail.json.removal).toBe('ARCHIVE');
    const r = await http('DELETE', `/events/${ev.id}`, tokens.manager, {
      reason: 'Not running it',
    });
    expect(r.json.outcome).toBe('ARCHIVED');
    expect((await db!.event.findUnique({ where: { id: ev.id } })).status).toBe('ARCHIVED');
    const p = (await inApp(ev.id))[0].payload;
    expect(p).toMatchObject({
      previousStatus: 'DRAFT',
      actorRole: 'ORGANIZER_MANAGER',
      actorName: 'Ravi Teja',
    });
  });

  maybe('an admin deleting from the console archives too, without paging the admins', async () => {
    const ev = await makeEvent('Duplicate Listing');
    // Staff confirm with the exact name and a reason; without either nothing happens.
    const title = `Duplicate Listing ${suffix}`;
    for (const body of [
      { reason: 'Duplicate of another listing' },
      { reason: 'Duplicate of another listing', confirmTitle: 'Duplicate Listing' },
      { reason: 'dup', confirmTitle: title },
    ]) {
      expect((await http('DELETE', `/events/${ev.id}`, tokens.super, body)).status).toBe(400);
    }
    expect((await db!.event.findUnique({ where: { id: ev.id } }))?.status).toBe('PUBLISHED');
    const r = await http('DELETE', `/events/${ev.id}`, tokens.super, {
      reason: 'Duplicate of another listing',
      confirmTitle: title,
    });
    expect(r.status).toBe(200);
    expect(r.json.outcome).toBe('ARCHIVED');
    expect(await notices(ev.id)).toHaveLength(0);
  });

  // ── Cancel, show cancel, reschedule, pause ─────────────────────────────────────────

  maybe(
    'cancelling a multi-show US event pages once, not once per date, and once on retry',
    async () => {
      const ev = await makeEvent('Brooklyn Folk Night', {
        market: 'US',
        dates: [new Date('2027-03-06T00:00:00.000Z'), new Date('2027-03-20T23:00:00.000Z')],
      });
      const r = await http('POST', `/events/${ev.id}/cancel`, tokens.owner, {
        reason: 'The headliner is unwell',
      });
      expect(r.status).toBeLessThan(300);
      expect(r.json.datesCancelled).toBe(2);
      const rows = await inApp(ev.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].payload).toMatchObject({
        action: 'CANCELLED',
        previousStatus: 'PUBLISHED',
        newStatus: 'CANCELLED',
        reason: 'The headliner is unwell',
        timeZone: 'America/New_York',
        datesCancelled: 2,
      });

      // Retried: the cancellation runs again (it is idempotent), the notice does not.
      const again = await http('POST', `/events/${ev.id}/cancel`, tokens.owner, {
        reason: 'The headliner is unwell',
      });
      expect(again.status).toBeLessThan(300);
      expect(await inApp(ev.id)).toHaveLength(1);
    },
  );

  maybe('cancelling a draft that was never submitted pages nobody', async () => {
    const ev = await makeEvent('Unsent Draft', { status: 'DRAFT' });
    const r = await http('POST', `/events/${ev.id}/cancel`, tokens.owner, {
      reason: 'Changed my mind',
    });
    expect(r.status).toBeLessThan(300);
    expect(await notices(ev.id)).toHaveLength(0);
  });

  maybe('cancelling one show pages once with that date; a retry pages nobody', async () => {
    const ev = await makeEvent('Kuchipudi Evening', {
      dates: [new Date('2027-02-05T13:30:00.000Z'), new Date('2027-02-06T13:30:00.000Z')],
    });
    const r = await http('POST', `/shows/${ev.sessions[0]}/cancel`, tokens.owner, {
      reason: 'Hall closed that evening',
    });
    expect(r.status).toBeLessThan(300);
    const rows = await inApp(ev.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toMatchObject({
      action: 'SHOW_CANCELLED',
      sessionId: ev.sessions[0],
      startsAt: '2027-02-05T13:30:00.000Z',
      timeZone: 'Asia/Kolkata',
      reason: 'Hall closed that evening',
      sessionCount: 1,
    });
    await http('POST', `/shows/${ev.sessions[0]}/cancel`, tokens.owner, { reason: 'again' });
    expect(await inApp(ev.id)).toHaveLength(1);
  });

  maybe('moving a US date across the clock change pages once with both times', async () => {
    const was = new Date('2027-10-30T23:00:00.000Z'); // 7:00 pm EDT
    const ev = await makeEvent('Harbor Jazz', { market: 'US', dates: [was] });
    const now = new Date('2027-11-06T23:00:00.000Z'); // 6:00 pm EST
    const body = {
      startsAt: now.toISOString(),
      endsAt: new Date(now.getTime() + 2 * HOUR).toISOString(),
    };
    const r = await http('POST', `/shows/${ev.sessions[0]}/retime`, tokens.manager, body);
    expect(r.status).toBeLessThan(300);
    const rows = await inApp(ev.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toMatchObject({
      action: 'RESCHEDULED',
      previousStartsAt: was.toISOString(),
      startsAt: now.toISOString(),
      timeZone: 'America/New_York',
      actorRole: 'ORGANIZER_MANAGER',
    });
    // The same move saved twice is one notice.
    await http('POST', `/shows/${ev.sessions[0]}/retime`, tokens.manager, body);
    expect(await inApp(ev.id)).toHaveLength(1);

    // Back to the first time, then to the second again: two more real moves, two more notices.
    const back = {
      startsAt: was.toISOString(),
      endsAt: new Date(was.getTime() + 2 * HOUR).toISOString(),
    };
    expect(
      (await http('POST', `/shows/${ev.sessions[0]}/retime`, tokens.manager, back)).status,
    ).toBeLessThan(300);
    expect(
      (await http('POST', `/shows/${ev.sessions[0]}/retime`, tokens.manager, body)).status,
    ).toBeLessThan(300);
    const moves = await inApp(ev.id);
    expect(moves).toHaveLength(3);
    expect(moves.map((n) => n.payload.startsAt)).toEqual([
      now.toISOString(),
      was.toISOString(),
      now.toISOString(),
    ]);
  });

  /**
   * Holds the event row locked in another session while `during` runs, then runs `write` in
   * that session and commits. A request started inside `during` that touches the row must wait
   * for the commit and then decide on what the write left.
   */
  async function whileLocked(
    eventId: string,
    during: () => Promise<void>,
    write: (tx: Client) => Promise<void>,
  ) {
    const locker: Client = new PrismaClient({ datasources: { db: { url } } });
    try {
      await locker.$transaction(
        async (tx: Client) => {
          await tx.$queryRaw`SELECT id FROM "Event" WHERE id = ${eventId} FOR UPDATE`;
          await during();
          // Long enough for the request to reach the row and wait on the lock.
          await new Promise((r) => setTimeout(r, 1500));
          await write(tx);
        },
        { timeout: 30_000 },
      );
    } finally {
      await locker.$disconnect();
    }
  }

  maybe('a draft submitted while its delete is in flight is not deleted', async () => {
    const ev = await makeEvent('Race Draft', { status: 'DRAFT' });
    let pending: Promise<{ status: number }> | undefined;
    await whileLocked(
      ev.id,
      async () => {
        pending = http('DELETE', `/events/${ev.id}`, tokens.owner, {});
      },
      // The submission lands first: what submit writes, the status and its audit row.
      async (tx) => {
        await tx.event.update({ where: { id: ev.id }, data: { status: 'UNDER_REVIEW' } });
      },
    );
    const res = await pending!;
    expect(res.status).toBe(409);
    const row = await db!.event.findUnique({ where: { id: ev.id } });
    expect(row?.status).toBe('UNDER_REVIEW');
  });

  maybe('a booking that lands while an archive is in flight stops the archive', async () => {
    const ev = await makeEvent('Race Archive');
    let pending: Promise<{ status: number }> | undefined;
    await whileLocked(
      ev.id,
      async () => {
        pending = http('DELETE', `/events/${ev.id}`, tokens.owner, { reason: 'Not running it' });
      },
      async (tx) => {
        await tx.booking.create({
          data: {
            organizationId: orgId,
            eventId: ev.id,
            eventSessionId: ev.sessions[0],
            buyerName: 'Late Buyer',
            buyerEmail: `late-${suffix}@example.test`,
            status: 'PENDING_PAYMENT',
            paymentMethod: 'ONLINE',
            currency: 'INR',
            subtotalMinor: 1000,
            totalMinor: 1000,
            holdExpiresAt: new Date(Date.now() + 600_000),
          },
        });
      },
    );
    const res = await pending!;
    expect(res.status).toBe(409);
    expect((await db!.event.findUnique({ where: { id: ev.id } }))?.status).toBe('PUBLISHED');
    await db!.booking.deleteMany({ where: { eventId: ev.id } });
  });

  maybe(
    "an archived event's dates hold no room and are not upcoming; they are not cancelled",
    async () => {
      const screen = await db!.screen.create({
        data: { venueId: venues.IN, name: `Hall A ${suffix}`, capacity: 50 },
      });
      const at = new Date(Date.now() + 30 * DAY);
      const archived = await makeEvent('Put Away', { dates: [at] });
      const live = await makeEvent('Still On', { dates: [new Date(at.getTime() + 2 * DAY)] });
      await db!.eventSession.updateMany({
        where: { id: { in: [archived.sessions[0], live.sessions[0]] } },
        data: { screenId: screen.id },
      });
      const before = await http('GET', `/venues/spaces/${screen.id}`, tokens.owner);
      expect(before.json.upcomingSessions).toBe(2);
      const del = await http('DELETE', `/events/${archived.id}`, tokens.owner, { reason: 'Moved' });
      expect(del.json.outcome).toBe('ARCHIVED');

      const after = await http('GET', `/venues/spaces/${screen.id}`, tokens.owner);
      expect(after.json.upcomingSessions).toBe(1);
      // The room is free at the archived date's time: the live date can move into it.
      const moved = await http('POST', `/shows/${live.sessions[0]}/retime`, tokens.owner, {
        startsAt: at.toISOString(),
        endsAt: new Date(at.getTime() + 2 * HOUR).toISOString(),
      });
      expect(moved.status).toBeLessThan(300);
      // Never cancelled: cancelling a date refunds and tells its buyers.
      expect(
        (await db!.eventSession.findUnique({ where: { id: archived.sessions[0] } }))?.status,
      ).toBe('SCHEDULED');
      await db!.eventSession.updateMany({
        where: { screenId: screen.id },
        data: { screenId: null },
      });
      await db!.screen.delete({ where: { id: screen.id } });
    },
  );

  maybe('moving a date of a never-submitted draft pages nobody', async () => {
    const ev = await makeEvent('Draft Dates', { status: 'DRAFT' });
    const at = new Date(Date.now() + 20 * DAY);
    const r = await http('POST', `/shows/${ev.sessions[0]}/retime`, tokens.owner, {
      startsAt: at.toISOString(),
      endsAt: new Date(at.getTime() + HOUR).toISOString(),
    });
    expect(r.status).toBeLessThan(300);
    expect(await notices(ev.id)).toHaveLength(0);
  });

  maybe('each pause pages once; pause, resume, pause is two notices', async () => {
    const ev = await makeEvent('Telugu Stand-up');
    expect((await http('POST', `/events/${ev.id}/pause`, tokens.owner)).status).toBeLessThan(300);
    expect(await inApp(ev.id)).toHaveLength(1);
    expect((await inApp(ev.id))[0].payload).toMatchObject({
      action: 'PAUSED',
      previousStatus: 'PUBLISHED',
      newStatus: 'PAUSED',
    });
    // A second pause of a paused event is refused, and pages nobody.
    expect((await http('POST', `/events/${ev.id}/pause`, tokens.owner)).status).toBe(409);
    expect(await inApp(ev.id)).toHaveLength(1);
    await http('POST', `/events/${ev.id}/resume`, tokens.owner);
    await http('POST', `/events/${ev.id}/pause`, tokens.owner);
    expect(await inApp(ev.id)).toHaveLength(2);
  });

  maybe(
    'the same notice raised twice (a retry, a second worker) reaches each admin once',
    async () => {
      const { EventLifecycleNoticeService } =
        await import('../notifications/producers/event-lifecycle-notices.service');
      const svc = app!.get(EventLifecycleNoticeService);
      const ev = await makeEvent('Twice Told', { dates: [new Date('2027-05-01T13:30:00.000Z')] });
      const input = {
        action: 'SHOW_CANCELLED' as const,
        eventId: ev.id,
        actorUserId: ids.owner,
        reason: 'Rain',
        session: { id: ev.sessions[0], startsAt: new Date('2027-05-01T13:30:00.000Z') },
        discriminator: ev.sessions[0],
      };
      await Promise.all([svc.notify(input), svc.notify(input)]);
      await svc.notify(input);
      expect(await inApp(ev.id)).toHaveLength(1);
      // A different date of the same event is its own notice.
      await svc.notify({ ...input, discriminator: 'another-session' });
      expect(await inApp(ev.id)).toHaveLength(2);
    },
  );

  // ── History ────────────────────────────────────────────────────────────────────────

  maybe('the admin history reads the event and its dates, oldest first, with roles', async () => {
    const ev = await makeEvent('Rangoli Class', {
      dates: [new Date('2027-04-01T04:30:00.000Z'), new Date('2027-04-08T04:30:00.000Z')],
    });
    const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 10, m));
    await db!.auditLog.createMany({
      data: [
        {
          action: 'EVENT_CREATED',
          entityType: 'Event',
          entityId: ev.id,
          organizationId: orgId,
          actorUserId: ids.owner,
          createdAt: at(0),
        },
        {
          action: 'EVENT_SUBMITTED_FOR_REVIEW',
          entityType: 'Event',
          entityId: ev.id,
          organizationId: orgId,
          actorUserId: ids.owner,
          createdAt: at(1),
          metadata: { reviewKind: 'NEW' },
        },
        {
          action: 'EVENT_APPROVED',
          entityType: 'Event',
          entityId: ev.id,
          organizationId: orgId,
          actorUserId: ids.reviewer,
          createdAt: at(2),
          metadata: { approvedVersion: { revision: 'r1', version: { big: 'x'.repeat(2000) } } },
        },
        {
          action: 'PLATFORM_ORGANIZER_ACCESS_ALLOWED',
          entityType: 'Event',
          entityId: ev.id,
          organizationId: orgId,
          actorUserId: ids.reviewer,
          createdAt: at(3),
        },
      ],
    });
    await http('POST', `/shows/${ev.sessions[1]}/cancel`, tokens.manager, {
      reason: 'Teacher away',
    });
    await http('DELETE', `/events/${ev.id}`, tokens.owner, { reason: 'Season over' });

    const h = await http('GET', `/admin/events/${ev.id}/history`, tokens.reviewer);
    expect(h.status).toBe(200);
    const actions = (h.json.entries as { action: string }[]).map((e) => e.action);
    expect(actions).toEqual([
      'EVENT_CREATED',
      'EVENT_SUBMITTED_FOR_REVIEW',
      'EVENT_APPROVED',
      'SHOW_CANCELLED',
      'EVENT_ARCHIVED',
    ]);
    const byAction = Object.fromEntries(
      (
        h.json.entries as {
          action: string;
          actor: { role: string };
          entityType: string;
          metadata: Record<string, unknown>;
        }[]
      ).map((e) => [e.action, e]),
    );
    expect(byAction.EVENT_CREATED.actor.role).toBe('ORGANIZER_OWNER');
    expect(byAction.EVENT_APPROVED.actor.role).toBe('ADMIN');
    expect(byAction.SHOW_CANCELLED.actor.role).toBe('ORGANIZER_MANAGER');
    expect(byAction.SHOW_CANCELLED.entityType).toBe('EventSession');
    expect(byAction.EVENT_ARCHIVED.metadata).toMatchObject({ reason: 'Season over' });
    // The approved version is not shipped to the timeline, only its revision.
    expect(byAction.EVENT_APPROVED.metadata).toEqual({ approvedVersion: { revision: 'r1' } });
    expect(h.json.event).toMatchObject({ status: 'ARCHIVED', archiveReason: 'Season over' });
    expect(h.json.timeZone).toBe('Asia/Kolkata');
  });

  maybe('a deleted event keeps its history for admins', async () => {
    const ev = await makeEvent('Gone Draft', { status: 'DRAFT' });
    await http('DELETE', `/events/${ev.id}`, tokens.owner, {});
    const h = await http('GET', `/admin/events/${ev.id}/history`, tokens.reviewer);
    expect(h.status).toBe(200);
    expect(h.json.event).toBeNull();
    expect(h.json.title).toBe(`Gone Draft ${suffix}`);
    expect((h.json.entries as { action: string }[]).map((e) => e.action)).toEqual([
      'EVENT_DELETED',
    ]);
  });

  maybe(
    'the history is closed to organizers and to staff without the audit capability',
    async () => {
      const ev = await makeEvent('Closed Book');
      expect((await http('GET', `/admin/events/${ev.id}/history`, tokens.owner)).status).toBe(403);
      expect((await http('GET', `/admin/events/${ev.id}/history`, tokens.noaudit)).status).toBe(
        403,
      );
      expect((await http('GET', `/admin/events/${ev.id}/history`)).status).toBe(401);
      expect((await http('GET', `/admin/events/${ev.id}/history`, tokens.super)).status).toBe(200);
    },
  );
});
