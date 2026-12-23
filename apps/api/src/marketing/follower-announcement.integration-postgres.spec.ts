import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NotificationService } from '../notifications/notification.service';
import { SuppressionService } from '../notifications/delivery/suppression.service';
import { SaleEligibilityService } from '../pricing/cinema-policy/sale-eligibility.service';
import { CommunicationConsentService } from '../engagement/communication-consent.service';
import { APP_UPDATES_SOURCE } from '../engagement/organizer-follow.service';
import { FollowerAnnouncementService } from './follower-announcement.service';

/**
 * integration-real-postgres: "Tell your followers" on real rows.
 *
 *   - WHO: only a follower with an app device whose ACCOUNT's newest app (push) decision for this
 *     organizer is YES, with no unsubscribe, no "new events" off, no push opt-out. Email consent
 *     and guest-checkout rows never count. Each exclusion has its own person below.
 *   - LIMITS: one per event, 2 per organization per rolling 7 days, quiet hours 21:00-09:00 at
 *     the venue (queued for 09:00, nothing sent before).
 *   - ROLE AND TENANCY: owner or manager seat only; another organization's event is not found.
 *   - SWITCH: unset is off, and the server refuses.
 *   - ATTRIBUTION: results count confirmed bookings tagged `push`, nothing else.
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
/** 12:00 in Kolkata (06:30 UTC), two days from now: daytime at the venue. */
const noonIst = (() => {
  const d = new Date(Date.now() + 2 * DAY);
  d.setUTCHours(6, 30, 0, 0);
  return d;
})();
/** 22:30 the same day in Kolkata (17:00 UTC): quiet hours. */
const nightIst = new Date(noonIst.getTime() + 10.5 * 3600_000);
/** 09:00 the next morning in Kolkata (03:30 UTC). */
const nextNineIst = new Date(noonIst.getTime() + 21 * 3600_000);

describe('integration-real-postgres: follower push announcements', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  const suffix = `fpa-${Date.now()}`;
  const orgIds: string[] = [];
  const userIds: string[] = [];
  const ids: Record<string, string> = {};
  const people: Record<string, { id: string; email: string }> = {};
  let emailGrant: (userId: string, organizationId: string) => Promise<unknown>;
  let guestGrant: (
    email: string,
    organizationId: string,
    channel: string,
    userId?: string,
  ) => Promise<unknown>;
  let pushGrant: (
    userId: string,
    organizationId: string,
    granted: boolean,
    ago?: number,
  ) => Promise<unknown>;
  let makeFollower: (key: string, organizationId: string) => Promise<string>;

  const config = (on: boolean) => ({
    get: (k: string) => (k === 'FOLLOWER_PUSH_ANNOUNCEMENTS_ENABLED' && on ? 'true' : undefined),
  });
  let notifications: NotificationService;
  const build = (on = true) =>
    new FollowerAnnouncementService(
      db as never,
      config(on) as never,
      // Membership itself is OrgAccessService's (tested on its own); the seat check here is real.
      { assertMember: async () => undefined } as never,
      { record: async () => undefined } as never,
      notifications,
      new SaleEligibilityService(db as never, { resolve: async () => null } as never),
    );
  const user = (key: string) => ({ id: people[key].id, roles: ['CUSTOMER'] }) as never;

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db!.$queryRaw`SELECT 1 FROM "OrganizerAnnouncement" LIMIT 1`;
      available = true;
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - DB unavailable');
      return;
    }
    notifications = Object.assign(Object.create(NotificationService.prototype), {
      prisma: db,
      channels: { has: (c: string) => c === 'push' },
    }) as NotificationService;

    const org = async (key: string, status = 'APPROVED') => {
      const o = await db!.organization.create({
        data: { name: `Org ${key} ${suffix}`, slug: `org-${key}-${suffix}`, status },
      });
      orgIds.push(o.id);
      ids[key] = o.id;
      return o.id;
    };
    const A = await org('A');
    const B = await org('B');
    const Q = await org('Q');
    const S = await org('S', 'SUSPENDED');
    await org('G');
    await org('R');

    const person = async (key: string) => {
      const email = `${key}-${suffix}@test.invalid`;
      const u = await db!.user.create({
        data: { email, passwordHash: 'x', fullName: `${key} T`, locale: 'en' },
      });
      userIds.push(u.id);
      people[key] = { id: u.id, email };
      return u.id;
    };
    const follow = (userId: string, organizationId: string) =>
      db!.organizerFollow.create({ data: { userId, organizationId, source: 'ORGANIZER_PAGE' } });
    /** The account's own "notify me in the app" decision (what the app's switch writes). */
    const consent = (userId: string, organizationId: string, granted: boolean, ago = 0) =>
      db!.communicationConsent.create({
        data: {
          userId,
          subjectHash: `subj-${userId}`,
          organizationId,
          purpose: 'ORGANIZER_UPDATES',
          channel: 'push',
          granted,
          source: APP_UPDATES_SOURCE,
          createdAt: new Date(Date.now() - ago),
        },
      });
    emailGrant = (userId: string, organizationId: string) =>
      db!.communicationConsent.create({
        data: {
          userId,
          subjectHash: `subj-${userId}`,
          organizationId,
          purpose: 'ORGANIZER_UPDATES',
          channel: 'email',
          granted: true,
          source: 'following-preferences:ORGANIZER_UPDATES',
        },
      });
    /** A box ticked at guest checkout with this person's address: no account on the row. */
    guestGrant = (email: string, organizationId: string, channel: string, userId?: string) =>
      db!.communicationConsent.create({
        data: {
          userId: userId ?? null,
          subjectHash: CommunicationConsentService.subjectHash(email),
          organizationId,
          purpose: 'ORGANIZER_UPDATES',
          channel,
          granted: true,
          source: 'guest-checkout',
        },
      });
    pushGrant = consent;
    makeFollower = async (key: string, organizationId: string) => {
      const id = await person(key);
      await follow(id, organizationId);
      await device(id);
      return id;
    };
    const device = (userId: string, extra: Record<string, unknown> = {}) =>
      db!.userDevice.create({
        data: {
          userId,
          token: `ExponentPushToken[${userId}-${Math.random().toString(36).slice(2)}]`,
          platform: 'android',
          permissionStatus: 'granted',
          ...extra,
        },
      });
    /** A follower with consent and a device: eligible unless the caller adds an exclusion. */
    const eligible = async (key: string, organizationId: string) => {
      const id = await person(key);
      await follow(id, organizationId);
      await consent(id, organizationId, true, 60_000);
      await device(id);
      return id;
    };

    const ok = await eligible('ok', A);
    await follow(ok, Q);
    await consent(ok, Q, true, 60_000);
    // Exclusions, one reason each.
    const noConsent = await person('noConsent');
    await follow(noConsent, A);
    await device(noConsent);
    const stopped = await eligible('stopped', A);
    await consent(stopped, A, false); // newer than the grant: a stop wins
    await eligible('unsub', A);
    await db!.organizerSuppression.create({
      data: {
        organizationId: A,
        channel: 'email',
        destinationHash: SuppressionService.hash('email', people.unsub.email),
        reason: 'UNSUBSCRIBED',
      },
    });
    const optedOut = await eligible('optedOut', A);
    await db!.notificationPreference.create({
      data: { userId: optedOut, type: 'ORGANIZER_ANNOUNCEMENT', channel: 'push', enabled: false },
    });
    const newEventsOff = await eligible('newEventsOff', A);
    await db!.organizerNotificationPreference.create({
      data: { userId: newEventsOff, organizationId: A, newEvents: false },
    });
    const noDevice = await person('noDevice');
    await follow(noDevice, A);
    await consent(noDevice, A, true, 60_000);
    const denied = await person('denied');
    await follow(denied, A);
    await consent(denied, A, true, 60_000);
    await device(denied, { permissionStatus: 'denied' });
    await device(denied, { disabled: true });
    const notFollower = await person('notFollower');
    await consent(notFollower, A, true, 60_000);
    await device(notFollower);
    // Email "yes" only: not consent to a push.
    const emailOnly = await person('emailOnly');
    await follow(emailOnly, A);
    await device(emailOnly);
    await emailGrant(emailOnly, A);
    // Guest-checkout ticks on their address, with and without the account on the row.
    const guestTicked = await person('guestTicked');
    await follow(guestTicked, A);
    await device(guestTicked);
    await guestGrant(people.guestTicked.email, A, 'email');
    await guestGrant(people.guestTicked.email, A, 'push');
    await guestGrant(people.guestTicked.email, A, 'push', guestTicked);
    const otherOrgOnly = await person('otherOrgOnly');
    await follow(otherOrgOnly, A);
    await consent(otherOrgOnly, B, true, 60_000);
    await device(otherOrgOnly);
    const suspendedUser = await eligible('suspendedUser', A);
    await db!.user.update({ where: { id: suspendedUser }, data: { status: 'SUSPENDED' } });
    // A follower of the suspended organization, eligible in every other way.
    await follow(ok, S);
    await consent(ok, S, true, 60_000);

    // Seats.
    const seat = async (key: string, organizationId: string, role: string) => {
      const id = people[key]?.id ?? (await person(key));
      await db!.organizationMember.create({ data: { organizationId, userId: id, role } });
    };
    await seat('owner', A, 'ORGANIZER_OWNER');
    await seat('manager', A, 'ORGANIZER_MANAGER');
    await seat('staff', A, 'CHECKIN_STAFF');
    await seat('owner', Q, 'ORGANIZER_OWNER');
    await seat('owner', S, 'ORGANIZER_OWNER');
    await seat('ownerB', B, 'ORGANIZER_OWNER');

    const venue = async (organizationId: string) =>
      db!.venue.create({
        data: {
          organizationId,
          name: `Hall ${suffix}`,
          city: 'Hyderabad',
          country: 'India',
          timezone: 'Asia/Kolkata',
        },
      });
    const venues: Record<string, string> = {};
    for (const [k, o] of Object.entries({ A, B, Q, S, G: ids.G, R: ids.R })) {
      venues[k] = (await venue(o)).id;
    }
    const event = async (key: string, orgKey: string, status = 'PUBLISHED') => {
      const e = await db!.event.create({
        data: {
          organizationId: ids[orgKey],
          venueId: venues[orgKey],
          title: `${key} night ${suffix}`,
          slug: `${key.toLowerCase()}-${suffix}`,
          category: 'Music',
          status,
          publishedAt: new Date(),
        },
      });
      const start = new Date(Date.now() + 10 * DAY);
      const s = await db!.eventSession.create({
        data: { eventId: e.id, startsAt: start, endsAt: new Date(start.getTime() + 7_200_000) },
      });
      const tt = await db!.ticketType.create({
        data: { eventSessionId: s.id, name: 'General', priceMinor: 50000, quantityTotal: 100 },
      });
      await db!.ticketInventory.create({
        data: { ticketTypeId: tt.id, quantityTotal: 100, quantitySold: 0 },
      });
      ids[key] = e.id;
      ids[`${key}:session`] = s.id;
      ids[`${key}:tt`] = tt.id;
    };
    await event('E1', 'A');
    await event('E2', 'A');
    await event('E3', 'A');
    await event('Draft', 'A', 'DRAFT');
    await event('EB', 'B');
    await event('EQ', 'Q');
    await event('ES', 'S');
    await event('ER', 'R');
    await seat('owner', ids.R, 'ORGANIZER_OWNER');
  }, 180_000);

  afterAll(async () => {
    if (!db || !available) return;
    await db.notification.deleteMany({ where: { userId: { in: userIds } } });
    await db.booking.deleteMany({ where: { organizationId: { in: orgIds } } });
    await db.organizerAnnouncement.deleteMany({ where: { organizationId: { in: orgIds } } });
    await db.event.deleteMany({ where: { organizationId: { in: orgIds } } });
    await db.venue.deleteMany({ where: { organizationId: { in: orgIds } } });
    await db.organizerSuppression.deleteMany({ where: { organizationId: { in: orgIds } } });
    await db.communicationConsent.deleteMany({ where: { userId: { in: userIds } } });
    await db.organization.deleteMany({ where: { id: { in: orgIds } } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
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

  maybe('the recipient rule: exactly the one consenting, reachable follower', async () => {
    const svc = build();
    expect(await svc.recipientCount(ids.A)).toBe(1);
    const preview = await svc.preview(user('owner'), ids.A, ids.E1, noonIst);
    expect(preview).toMatchObject({ enabled: true, recipients: 1, canSend: true });
    // A count, never a person: no field of the preview names anybody.
    const text = JSON.stringify(preview);
    for (const p of Object.values(people)) {
      expect(text).not.toContain(p.email);
      expect(text).not.toContain(p.id);
    }
  });

  maybe('switch unset: preview says off, confirm is refused, nothing is written', async () => {
    const off = build(false);
    expect(await off.preview(user('owner'), ids.A, ids.E1, noonIst)).toEqual({ enabled: false });
    await expect(off.confirm(user('owner'), ids.A, ids.E1, noonIst)).rejects.toMatchObject({
      status: 403,
    });
    expect(await db!.organizerAnnouncement.count({ where: { organizationId: ids.A } })).toBe(0);
  });

  maybe(
    'role and tenancy: check-in staff and outsiders are refused, events are scoped',
    async () => {
      const svc = build();
      await expect(svc.confirm(user('staff'), ids.A, ids.E1, noonIst)).rejects.toMatchObject({
        status: 403,
      });
      await expect(svc.confirm(user('ownerB'), ids.A, ids.E1, noonIst)).rejects.toMatchObject({
        status: 403,
      });
      // Another organization's event is simply not found from this organization.
      await expect(svc.confirm(user('owner'), ids.A, ids.EB, noonIst)).rejects.toMatchObject({
        status: 404,
      });
      await expect(svc.confirm(user('owner'), ids.A, ids.Draft, noonIst)).rejects.toMatchObject({
        status: 400,
      });
      // A suspended organization: refused even for its own owner.
      await expect(svc.confirm(user('owner'), ids.S, ids.ES, noonIst)).rejects.toMatchObject({
        status: 403,
      });
      expect(await db!.organizerAnnouncement.count({ where: { organizationId: ids.A } })).toBe(0);
    },
  );

  maybe('confirm in daytime sends now, through push rows with the fixed payload only', async () => {
    const svc = build();
    const a = await svc.confirm(user('manager'), ids.A, ids.E1, noonIst);
    expect(a).toMatchObject({ status: 'SCHEDULED', eligible: 1 });
    expect(new Date(a.sendAt).getTime()).toBe(noonIst.getTime());

    const run = await svc.dispatchDue(noonIst);
    expect(run).toMatchObject({ queued: 1, pushes: 1 });
    const rows = await db!.notification.findMany({
      where: { type: 'ORGANIZER_ANNOUNCEMENT', userId: { in: userIds } },
    });
    expect(rows.map((r: { userId: string }) => r.userId)).toEqual([people.ok.id]);
    expect(rows[0]).toMatchObject({ channel: 'push', status: 'PENDING' });
    expect(Object.keys(rows[0].payload as object).sort()).toEqual(
      [
        'announcementId',
        'eventId',
        'eventSlug',
        'eventTitle',
        'organizerName',
        'source',
        'startsAt',
        'timeZone',
        'url',
      ].sort(),
    );
    // A second run writes nothing twice.
    expect(await svc.dispatchDue(new Date(noonIst.getTime() + 60_000))).toMatchObject({
      queued: 0,
    });
    expect(
      await db!.notification.count({
        where: { type: 'ORGANIZER_ANNOUNCEMENT', userId: { in: userIds } },
      }),
    ).toBe(1);
  });

  maybe('limits: one per event, and 2 per organization in a rolling 7 days', async () => {
    const svc = build();
    await expect(svc.confirm(user('owner'), ids.A, ids.E1, noonIst)).rejects.toMatchObject({
      status: 409,
    });
    await svc.confirm(user('owner'), ids.A, ids.E2, noonIst);
    await expect(svc.confirm(user('owner'), ids.A, ids.E3, noonIst)).rejects.toMatchObject({
      status: 429,
    });
    // Eight days later the first one has left the window.
    await db!.organizerAnnouncement.updateMany({
      where: { eventId: ids.E1 },
      data: { createdAt: new Date(noonIst.getTime() - 8 * DAY) },
    });
    await expect(svc.confirm(user('owner'), ids.A, ids.E3, noonIst)).resolves.toMatchObject({
      status: 'SCHEDULED',
    });
  });

  maybe('quiet hours: confirmed at 22:30 venue time it waits for 09:00', async () => {
    const svc = build();
    const a = await svc.confirm(user('owner'), ids.Q, ids.EQ, nightIst);
    expect(new Date(a.sendAt).toISOString()).toBe(nextNineIst.toISOString());
    const pushesFor = () =>
      db!.notification.count({
        where: {
          type: 'ORGANIZER_ANNOUNCEMENT',
          payload: { path: ['announcementId'], equals: a.id },
        },
      });
    const statusOf = async () =>
      (await db!.organizerAnnouncement.findUnique({ where: { id: a.id } }))?.status;
    await svc.dispatchDue(new Date(nextNineIst.getTime() - 60_000));
    expect(await statusOf()).toBe('SCHEDULED');
    expect(await pushesFor()).toBe(0);
    await svc.dispatchDue(nextNineIst);
    expect(await statusOf()).toBe('QUEUED');
    expect(await pushesFor()).toBe(1);
  });

  maybe(
    'at send time a switched-off feature or a stopped event skips, and sends nothing',
    async () => {
      const svc = build();
      await db!.organizerAnnouncement.deleteMany({ where: { eventId: ids.E3 } });
      await svc.confirm(user('owner'), ids.A, ids.E3, noonIst);
      const off = build(false);
      expect(await off.dispatchDue(noonIst)).toMatchObject({ skipped: 1, queued: 0 });
      const row = await db!.organizerAnnouncement.findUnique({ where: { eventId: ids.E3 } });
      expect(row).toMatchObject({ status: 'SKIPPED', skipReason: 'SWITCHED_OFF' });
    },
  );

  maybe('results: confirmed bookings tagged push, per currency, nothing else', async () => {
    const book = (tag: string, status: string, source: string | null, subtotal: number) =>
      db!.booking
        .create({
          data: {
            organizationId: ids.A,
            eventId: ids.E1,
            eventSessionId: ids['E1:session'],
            buyerName: `B ${tag}`,
            buyerEmail: `b-${tag}-${suffix}@test.invalid`,
            status,
            source,
            currency: 'INR',
            subtotalMinor: subtotal,
            discountMinor: 0,
            totalMinor: subtotal,
            confirmedAt: status === 'CONFIRMED' ? new Date() : null,
            holdExpiresAt: new Date(Date.now() + DAY),
          },
        })
        .then((b: { id: string }) =>
          db!.bookingItem.create({
            data: {
              bookingId: b.id,
              kind: 'TICKET',
              ticketTypeId: ids['E1:tt'],
              quantity: 2,
              unitPriceMinor: subtotal / 2,
              lineTotalMinor: subtotal,
            },
          }),
        );
    await book('p1', 'CONFIRMED', 'push', 100000);
    await book('p2', 'CANCELLED', 'push', 70000);
    await book('q1', 'CONFIRMED', 'qr', 50000);
    const out = await build().results(user('owner'), ids.A);
    const e1 = out.announcements.find((a) => a.eventId === ids.E1);
    expect(e1?.sales).toEqual([
      { currency: 'INR', bookings: 1, tickets: 2, ticketRevenueMinor: 100000 },
    ]);
    expect(e1).toMatchObject({ status: 'QUEUED', queued: 1, opened: null });
  });

  maybe('consent: a guest tick, an email yes, or a withdrawn push yes each give 0', async () => {
    const svc = build();
    const G = ids.G;
    const g = await makeFollower('gOnly', G);
    // The reviewer's case: one guest-checkout grant on the address, nothing else.
    await guestGrant(people.gOnly.email, G, 'email');
    expect(await svc.recipientCount(G)).toBe(0);
    await guestGrant(people.gOnly.email, G, 'push');
    await guestGrant(people.gOnly.email, G, 'push', g);
    expect(await svc.recipientCount(G)).toBe(0);
    // Email consent is not push consent.
    await emailGrant(g, G);
    expect(await svc.recipientCount(G)).toBe(0);
    // Only the account's own app switch counts...
    await pushGrant(g, G, true, 60_000);
    expect(await svc.recipientCount(G)).toBe(1);
    // ...and turning it off stops it, even with a later guest tick.
    await pushGrant(g, G, false, 30_000);
    expect(await svc.recipientCount(G)).toBe(0);
    await guestGrant(people.gOnly.email, G, 'push', g);
    expect(await svc.recipientCount(G)).toBe(0);
  });

  maybe('a send that stopped part-way is finished once: one push per person', async () => {
    const svc = build();
    const R = ids.R;
    const r1 = await makeFollower('r1', R);
    const r2 = await makeFollower('r2', R);
    await pushGrant(r1, R, true, 60_000);
    await pushGrant(r2, R, true, 60_000);
    const a = await svc.confirm(user('owner'), R, ids.ER, noonIst);
    await svc.dispatchDue(noonIst);
    const rowsOf = () =>
      db!.notification.findMany({
        where: {
          type: 'ORGANIZER_ANNOUNCEMENT',
          payload: { path: ['announcementId'], equals: a.id },
        },
        select: { id: true, userId: true },
      });
    expect((await rowsOf()).length).toBe(2);
    // The worker died after writing one push: one row gone, no count, last touched 20 min ago.
    const stall = async () =>
      db!.organizerAnnouncement.update({
        where: { id: a.id },
        data: { queuedCount: null, updatedAt: new Date(noonIst.getTime() - 20 * 60_000) },
      });
    await db!.notification.delete({ where: { id: (await rowsOf())[0].id } });
    await stall();
    expect(await svc.dispatchDue(noonIst)).toMatchObject({ resumed: 1, pushes: 1 });
    // Run the whole fan-out again: the dedupe key adds nothing.
    await stall();
    expect(await svc.dispatchDue(noonIst)).toMatchObject({ resumed: 1, pushes: 0 });
    const rows = await rowsOf();
    expect(rows.map((x: { userId: string }) => x.userId).sort()).toEqual([r1, r2].sort());
    expect(await db!.organizerAnnouncement.findUnique({ where: { id: a.id } })).toMatchObject({
      status: 'QUEUED',
      queuedCount: 2,
    });
  });

  maybe('a late tick in quiet hours waits for 09:00 instead of sending at night', async () => {
    const svc = build();
    const R = ids.R;
    await db!.organizerAnnouncement.deleteMany({ where: { eventId: ids.ER } });
    const a = await svc.confirm(user('owner'), R, ids.ER, noonIst);
    // The worker was down all evening and first runs at 22:30 venue time.
    expect(await svc.dispatchDue(nightIst)).toMatchObject({ rescheduled: 1, queued: 0 });
    const row = await db!.organizerAnnouncement.findUnique({ where: { id: a.id } });
    expect(row).toMatchObject({ status: 'SCHEDULED' });
    expect(row!.sendAt.toISOString()).toBe(nextNineIst.toISOString());
    expect(
      await db!.notification.count({
        where: {
          type: 'ORGANIZER_ANNOUNCEMENT',
          payload: { path: ['announcementId'], equals: a.id },
        },
      }),
    ).toBe(0);
  });

  maybe('a skipped one frees the event and does not count toward the weekly limit', async () => {
    const R = ids.R;
    await db!.organizerAnnouncement.deleteMany({ where: { organizationId: R } });
    await build().confirm(user('owner'), R, ids.ER, noonIst);
    // Switched off at send time: SKIPPED, nothing sent.
    expect(await build(false).dispatchDue(noonIst)).toMatchObject({ skipped: 1 });
    const svc = build();
    const preview = await svc.preview(user('owner'), R, ids.ER, noonIst);
    expect(preview).toMatchObject({ canSend: true, usedInWindow: 0 });
    const again = await svc.confirm(user('owner'), R, ids.ER, noonIst);
    expect(again).toMatchObject({ status: 'SCHEDULED', skipReason: null });
    expect(await db!.organizerAnnouncement.count({ where: { organizationId: R } })).toBe(1);
  });

  describe('a stalled send is re-checked before it is finished', () => {
    const rowsFor = (announcementId: string) =>
      db!.notification.findMany({
        where: {
          type: 'ORGANIZER_ANNOUNCEMENT',
          payload: { path: ['announcementId'], equals: announcementId },
        },
        select: { id: true, userId: true },
      });
    /** Confirm, send to both R followers at `at`, then lose one push and stall the row. */
    const sendThenStall = async (at: Date) => {
      await db!.organizerAnnouncement.deleteMany({ where: { organizationId: ids.R } });
      const svc = build();
      const a = await svc.confirm(user('owner'), ids.R, ids.ER, noonIst);
      expect(await svc.dispatchDue(at)).toMatchObject({ queued: 1, pushes: 2 });
      await db!.notification.delete({ where: { id: (await rowsFor(a.id))[0].id } });
      await db!.organizerAnnouncement.update({
        where: { id: a.id },
        data: { queuedCount: null, updatedAt: new Date(at.getTime() - 1000) },
      });
      return a.id;
    };

    maybe('claimed at 20:58, re-run at 21:08: nothing more until 09:00', async () => {
      const claimedAt = new Date(noonIst.getTime() + (8 * 60 + 58) * 60_000); // 20:58 IST
      const rerunAt = new Date(claimedAt.getTime() + 10 * 60_000); // 21:08 IST
      const id = await sendThenStall(claimedAt);
      const svc = build();
      expect(await svc.dispatchDue(rerunAt)).toMatchObject({ rescheduled: 1, pushes: 0 });
      expect((await rowsFor(id)).length).toBe(1);
      const row = await db!.organizerAnnouncement.findUnique({ where: { id } });
      expect(row).toMatchObject({ status: 'SCHEDULED' });
      expect(row!.sendAt.toISOString()).toBe(nextNineIst.toISOString());
      // Still night just before 09:00.
      await svc.dispatchDue(new Date(nextNineIst.getTime() - 60_000));
      expect((await rowsFor(id)).length).toBe(1);
      // At 09:00 the missing push goes, once.
      expect(await svc.dispatchDue(nextNineIst)).toMatchObject({ queued: 1, pushes: 1 });
      const rows = await rowsFor(id);
      expect(new Set(rows.map((r: { userId: string }) => r.userId)).size).toBe(2);
      expect(rows.length).toBe(2);
      expect(await db!.organizerAnnouncement.findUnique({ where: { id } })).toMatchObject({
        status: 'QUEUED',
        queuedCount: 2,
      });
    });

    maybe(
      'parked for 09:00, then cancelled: it stays sent, so it cannot go out twice',
      async () => {
        const claimedAt = new Date(noonIst.getTime() + (8 * 60 + 58) * 60_000); // 20:58 IST
        const id = await sendThenStall(claimedAt);
        expect(
          await build().dispatchDue(new Date(claimedAt.getTime() + 10 * 60_000)),
        ).toMatchObject({ rescheduled: 1 });
        await db!.event.update({ where: { id: ids.ER }, data: { status: 'CANCELLED' } });
        try {
          expect(await build().dispatchDue(nextNineIst)).toMatchObject({ skipped: 0, pushes: 0 });
          expect((await rowsFor(id)).length).toBe(1);
          expect(await db!.organizerAnnouncement.findUnique({ where: { id } })).toMatchObject({
            status: 'QUEUED',
            queuedCount: 1,
          });
        } finally {
          await db!.event.update({ where: { id: ids.ER }, data: { status: 'PUBLISHED' } });
        }
        // The event is used: a new announcement is refused, so nobody gets it twice.
        const preview = await build().preview(user('owner'), ids.R, ids.ER, nextNineIst);
        expect(preview).toMatchObject({ canSend: false, block: 'ALREADY_SENT' });
      },
    );

    maybe('event cancelled before the re-run: nothing more is sent', async () => {
      const id = await sendThenStall(noonIst);
      await db!.event.update({ where: { id: ids.ER }, data: { status: 'CANCELLED' } });
      try {
        // Re-run 15 minutes later, past the 10-minute stall window.
        const rerunAt = new Date(noonIst.getTime() + 15 * 60_000);
        expect(await build().dispatchDue(rerunAt)).toMatchObject({ resumed: 0, pushes: 0 });
        expect((await rowsFor(id)).length).toBe(1);
        expect(await db!.organizerAnnouncement.findUnique({ where: { id } })).toMatchObject({
          status: 'QUEUED',
          queuedCount: 1,
        });
      } finally {
        await db!.event.update({ where: { id: ids.ER }, data: { status: 'PUBLISHED' } });
      }
    });
  });
});
