import { FeedbackRequestService, FEEDBACK_REQUEST_MAX_ATTEMPTS } from './feedback-request.service';
import { EventFeedbackService } from './event-feedback.service';
import { PlatformFeedbackService } from './platform-feedback.service';
import { ExitFeedbackService } from './exit-feedback.service';
import {
  AdminMessageService,
  ADMIN_MESSAGES_PER_ADMIN_PER_DAY,
  ADMIN_MESSAGES_PER_RECIPIENT_PER_DAY,
} from './admin-message.service';
import { FeedbackDashboardService } from './feedback-dashboard.service';
import { ReviewsService } from '../reviews/reviews.service';
import { AccountDeletionService } from '../users/account-deletion.service';
import { SupportService } from '../support/support.service';
import { AuditService } from '../audit/audit.service';
import { NotificationTemplateService } from '../notifications/templates/notification-template.service';

/**
 * integration-real-postgres - retention and feedback, phase 2 and the review fixes.
 *
 * What only a real database proves: that a failing "How was it?" send stops holding the head
 * of the queue after the cap; that two concurrent platform-feedback submits write ONE row (the
 * advisory lock); that a film rating through a feedback link lands on the listing that was
 * asked about; that deletion feedback has nothing pointing back at the account; that the admin
 * message cap holds and is audited; and the dashboard's SQL (test events left out).
 *
 * Skips (never fabricates a pass) when no database is reachable.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PrismaClient } = require('@prisma/client');
type Client = InstanceType<typeof PrismaClient>;

const HOUR = 3_600_000;
const NOW = new Date();
const CONFIG: Record<string, string> = {
  FEEDBACK_REQUESTS_ENABLED: 'true',
  ORGANIZER_FEEDBACK_VIEW_ENABLED: 'true',
  ORGANIZER_PLATFORM_FEEDBACK_ENABLED: 'true',
  EXIT_FEEDBACK_ENABLED: 'true',
  ADMIN_DIRECT_EMAIL_ENABLED: 'true',
  APP_ENV: 'LOCAL',
  JWT_ACCESS_SECRET: 'jwt-secret-for-tests',
  CUSTOMER_WEB_URL: 'https://shop.example.test',
};
const config = { get: (k: string) => CONFIG[k] } as never;

describe('integration-real-postgres: retention phase 2', () => {
  const url = process.env.DATABASE_URL;
  let db: Client | undefined;
  let available = false;
  const suffix = `ret2-${Date.now()}`;
  // Comments are scrubbed of long digit runs (phone numbers), so text is matched on letters.
  const tag = `tag${Date.now().toString(36)}`;
  const ids = {
    org: '',
    otherOrg: '',
    venue: '',
    movie: '',
    users: {} as Record<string, string>,
    events: {} as Record<string, string>,
  };

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - DB unavailable');
      return;
    }
    ids.org = (
      await db.organization.create({ data: { name: `R2 ${suffix}`, slug: `r2-${suffix}` } })
    ).id;
    ids.otherOrg = (
      await db.organization.create({ data: { name: `R2b ${suffix}`, slug: `r2b-${suffix}` } })
    ).id;
    ids.venue = (
      await db.venue.create({
        data: { organizationId: ids.org, name: `V ${suffix}`, city: 'Boise', country: 'US' },
      })
    ).id;
    ids.movie = (
      await db.movie.create({
        data: {
          organizationId: ids.org,
          title: `Film ${suffix}`,
          slug: `film-${suffix}`,
          status: 'PUBLISHED',
          runtimeMinutes: 100,
          language: 'Telugu',
        },
      })
    ).id;
    for (const name of [
      'f1',
      'f2',
      'f3',
      'viewer',
      'leaver',
      'reader',
      'admin',
      'organizer',
      'busyAdmin',
      'teamMember',
    ]) {
      ids.users[name] = (
        await db.user.create({
          data: {
            email: `${name}+${suffix}@example.test`,
            passwordHash: 'not-a-real-hash',
            fullName: `${name} Person`,
          },
        })
      ).id;
    }
    const event = async (
      key: string,
      extra: Record<string, unknown> = {},
      organizationId = ids.org,
      lastEndHoursAgo = 5,
    ) => {
      const e = await db!.event.create({
        data: {
          organizationId,
          venueId: ids.venue,
          title: `${key} ${suffix}`,
          slug: `${key}-${suffix}`.toLowerCase(),
          category: 'Music',
          status: 'COMPLETED',
          ...extra,
        },
      });
      const end = new Date(NOW.getTime() - lastEndHoursAgo * HOUR);
      await db!.eventSession.create({
        data: {
          eventId: e.id,
          startsAt: new Date(end.getTime() - 2 * HOUR),
          endsAt: end,
          status: 'COMPLETED',
        },
      });
      ids.events[key] = e.id;
      return e.id;
    };
    await event('queue');
    await event('listingA', { movieId: ids.movie }, ids.org, 24 * 7);
    await event('listingB', { movieId: ids.movie }, ids.otherOrg, 5);
    await event('rated');
    await event('testRated', { testMarkedAt: new Date() });

    const book = async (eventId: string, userId: string, organizationId = ids.org) => {
      const session = await db!.eventSession.findFirst({ where: { eventId } });
      await db!.booking.create({
        data: {
          organizationId,
          eventId,
          eventSessionId: session!.id,
          userId,
          buyerName: 'Buyer',
          buyerEmail: `buyer+${suffix}@example.test`,
          subtotalMinor: 1000,
          totalMinor: 1000,
          holdExpiresAt: new Date(),
          status: 'CONFIRMED',
        },
      });
    };
    const { f1, f2, f3, viewer } = ids.users;
    for (const u of [f1, f2, f3]) await book(ids.events.queue, u);
    await book(ids.events.listingA, viewer);
    await book(ids.events.listingB, viewer, ids.otherOrg);
  }, 120_000);

  afterAll(async () => {
    if (!db || !available) return;
    const userIds = Object.values(ids.users);
    const orgIds = [ids.org, ids.otherOrg];
    await db.eventFeedbackRequest.deleteMany({ where: { userId: { in: userIds } } });
    await db.organizerPlatformFeedback.deleteMany({ where: { organizationId: { in: orgIds } } });
    await db.review.deleteMany({ where: { event: { organizationId: { in: orgIds } } } });
    await db.feedback.deleteMany({
      where: { OR: [{ organizationId: { in: orgIds } }, { message: { contains: tag } }] },
    });
    await db.notification.deleteMany({ where: { userId: { in: userIds } } });
    await db.auditLog.deleteMany({ where: { actorUserId: { in: userIds } } });
    await db.auditLog.deleteMany({ where: { entityId: { in: userIds } } });
    await db.booking.deleteMany({ where: { organizationId: { in: orgIds } } });
    await db.event.deleteMany({ where: { organizationId: { in: orgIds } } });
    await db.movie.deleteMany({ where: { id: ids.movie } });
    await db.venue.deleteMany({ where: { organizationId: ids.org } });
    await db.organizationMember.deleteMany({ where: { organizationId: { in: orgIds } } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.organization.deleteMany({ where: { id: { in: orgIds } } });
    await db.$disconnect();
  }, 120_000);

  const guard = () => {
    if (!available) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] test skipped - DB unavailable');
      return false;
    }
    return true;
  };

  /*
    Accounts: the default yes. Guests: only an address that ticked the box (the same rule the
    retention suite's fixtures use, since a sweep here may meet that suite's guests on the
    shared database).
  */
  const consent = {
    feedbackRequests: jest.fn(async (subject: { userId: string | null; email: string }) =>
      subject.userId
        ? { granted: true, decidedAt: null }
        : subject.email.startsWith('guest-a+')
          ? { granted: true, decidedAt: new Date() }
          : { granted: false, decidedAt: null },
    ),
    globalMarketingUnsubscribed: jest.fn().mockResolvedValue(false),
    optionalEmailSuppressed: jest.fn().mockResolvedValue(false),
    guestChoiceLocale: jest.fn().mockResolvedValue(null),
  };

  it('stops retrying a send that keeps failing, so the queue moves on (review finding 1)', async () => {
    if (!guard()) return;
    const { f1, f2, f3 } = ids.users;
    const failing = new Set([f1, f2]);
    const notifications = {
      send: jest.fn(async (input: { userId: string | null }) => {
        if (input.userId && failing.has(input.userId)) throw new TypeError('provider down');
      }),
    };
    const sweep = new FeedbackRequestService(
      db as never,
      notifications as never,
      consent as never,
      config,
    );
    const mine = async () =>
      (await sweep.dueCandidates(NOW, 1000)).filter((c) => c.eventId === ids.events.queue);

    // Batches of two, while two people always fail. Without the cap (and the failed-last
    // ordering) f1 and f2 hold the head of the queue on every tick and f3 is never asked.
    const reachedF3 = () => notifications.send.mock.calls.some(([input]) => input.userId === f3);
    for (let tick = 0; tick < 10 && !reachedF3(); tick += 1) {
      await sweep.runDue(NOW, { batchSize: 2 });
    }
    expect(reachedF3()).toBe(true);

    // Each failing person was tried at most the cap, then closed as SEND_FAILED.
    for (const userId of [f1, f2]) {
      const row = await db.eventFeedbackRequest.findUnique({
        where: { userId_eventId: { userId, eventId: ids.events.queue } },
      });
      expect(row.sentAt).toBeNull();
      expect(row.lastError).toBe('TypeError');
      expect(row.attempts).toBeLessThanOrEqual(FEEDBACK_REQUEST_MAX_ATTEMPTS);
    }
    // Keep sweeping until the failing two give up; then nobody from this event is due.
    for (let i = 0; i < FEEDBACK_REQUEST_MAX_ATTEMPTS; i += 1) await sweep.runDue(NOW);
    const tries = notifications.send.mock.calls.filter(([input]) => input.userId === f1);
    expect(tries).toHaveLength(FEEDBACK_REQUEST_MAX_ATTEMPTS);
    const closed = await db.eventFeedbackRequest.findMany({
      where: { eventId: ids.events.queue, userId: { in: [f1, f2] } },
    });
    expect(closed.map((r: { skippedReason: string }) => r.skippedReason)).toEqual([
      'SEND_FAILED',
      'SEND_FAILED',
    ]);
    expect(await mine()).toEqual([]);
    const f3Row = await db.eventFeedbackRequest.findUnique({
      where: { userId_eventId: { userId: f3, eventId: ids.events.queue } },
    });
    expect(f3Row.sentAt).not.toBeNull();
  });

  it('a retry after a failure claims the same row: one row, one email (review finding 1)', async () => {
    if (!guard()) return;
    const { f1 } = ids.users;
    // Re-open f1's row as if it had failed once, then let the send succeed.
    await db.eventFeedbackRequest.update({
      where: { userId_eventId: { userId: f1, eventId: ids.events.queue } },
      data: { skippedReason: null, attempts: 1 },
    });
    const notifications = { send: jest.fn().mockResolvedValue(undefined) };
    const sweep = new FeedbackRequestService(
      db as never,
      notifications as never,
      consent as never,
      config,
    );
    await Promise.all([sweep.runDue(NOW), sweep.runDue(NOW)]);
    const toF1 = notifications.send.mock.calls.filter(([input]) => input.userId === f1);
    expect(toF1).toHaveLength(1);
    expect(
      await db.eventFeedbackRequest.count({ where: { userId: f1, eventId: ids.events.queue } }),
    ).toBe(1);
  });

  it('two concurrent platform-feedback submits write one row (review finding 3)', async () => {
    if (!guard()) return;
    const access = { assertMember: jest.fn().mockResolvedValue(undefined) };
    const service = new PlatformFeedbackService(db as never, access as never, config);
    const user = { id: ids.users.organizer } as never;
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        service.submit(user, ids.org, { score: i + 4, comment: `try ${i}` }),
      ),
    );
    expect(results.filter((r) => r.recorded)).toHaveLength(1);
    expect(
      await db.organizerPlatformFeedback.count({ where: { userId: ids.users.organizer } }),
    ).toBe(1);
  });

  it('a film rating via a feedback link lands on the listing asked about (review finding 4)', async () => {
    if (!guard()) return;
    const { viewer } = ids.users;
    const reviews = new ReviewsService(db as never);
    // Rated the film last week through cinema A's listing, from the event page.
    await reviews.create({ id: viewer } as never, {
      eventId: ids.events.listingA,
      rating: 2,
      comment: 'Loved the songs',
    });
    // Asked about cinema B's listing, answers through the link.
    // (The sweeps above already asked the viewer about B; make sure the row is a fresh send.)
    const request = await db.eventFeedbackRequest.upsert({
      where: { userId_eventId: { userId: viewer, eventId: ids.events.listingB } },
      create: { userId: viewer, eventId: ids.events.listingB, sentAt: NOW },
      update: { sentAt: NOW, skippedReason: null, answeredAt: null },
    });
    const { signFeedbackToken, feedbackKey } = await import('./feedback-token');
    const token = signFeedbackToken(
      {
        requestId: request.id,
        userId: viewer,
        eventId: ids.events.listingB,
        issuedAt: Math.floor(NOW.getTime() / 1000),
      },
      feedbackKey(config),
    );
    const access = { assertMember: jest.fn().mockResolvedValue(undefined) };
    const feedback = new EventFeedbackService(db as never, reviews, access as never, config);
    // No comment this time: the one they wrote before is kept, not wiped.
    await feedback.submit(token, { rating: 5 });

    const onB = await feedback.forOrganizer({ id: 'x' } as never, ids.events.listingB);
    const onA = await feedback.forOrganizer({ id: 'x' } as never, ids.events.listingA);
    // B's organizer sees the answer its request got; A no longer counts this viewer.
    expect(onB).toMatchObject({ count: 1, average: 5 });
    expect(onA).toMatchObject({ count: 0 });
    // Still one voice for the film, with the earlier comment carried over.
    const film = await db.review.findMany({
      where: { userId: viewer, event: { movieId: ids.movie } },
    });
    expect(film).toHaveLength(1);
    expect(film[0]).toMatchObject({ eventId: ids.events.listingB, comment: 'Loved the songs' });
  });

  it('stores deletion feedback with nothing pointing back at the account', async () => {
    if (!guard()) return;
    const leaver = ids.users.leaver;
    await new AccountDeletionService(db as never, config).deleteMe(leaver, {
      reason: 'TOO_MANY_EMAILS',
      comment: `Too much mail ${tag}, write to leaver@example.test`,
    });
    const rows = await db.feedback.findMany({
      where: { kind: 'ACCOUNT_DELETION', message: { contains: tag } },
    });
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({
      userId: null,
      email: null,
      subject: 'TOO_MANY_EMAILS',
      status: 'CLOSED',
    });
    expect(row.message).toContain('[email removed]');
    expect(JSON.stringify(row)).not.toContain(leaver);
    // No stored field carries the moment of the deletion: day-only timestamps, a random id
    // (a cuid embeds its creation time) and no support reference (the sequence would date it).
    for (const [field, value] of Object.entries(row)) {
      if (value instanceof Date)
        expect(`${field}=${value.toISOString()}`).toMatch(/T00:00:00\.000Z$/);
    }
    expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(row.reference).toBeNull();
  });

  it('records event-change feedback, keeps it out of the support inbox, shows it on the dashboard', async () => {
    if (!guard()) return;
    const access = { assertMember: jest.fn().mockResolvedValue(undefined) };
    const exit = new ExitFeedbackService(db as never, access as never, config);
    const user = { id: ids.users.organizer } as never;
    await exit.recordEventChange(user, ids.org, {
      eventId: ids.events.rated,
      action: 'CANCEL',
      reason: 'LOW_SALES',
      comment: `Only four sold ${tag}`,
    });
    // A test-marked event's reason is left out of the dashboard.
    await exit.recordEventChange(user, ids.org, {
      eventId: ids.events.testRated,
      action: 'DELETE',
      reason: 'TEST_OR_MISTAKE',
      comment: `test ${tag}`,
    });
    const support = new SupportService(db as never);
    const inbox = await support.list({ page: 1, pageSize: 50, q: tag } as never);
    expect(inbox.data).toHaveLength(0);
    const chosen = await support.list({
      page: 1,
      pageSize: 50,
      q: tag,
      kind: 'EVENT_CHANGE',
    } as never);
    expect(chosen.data).toHaveLength(2);

    // Ratings: 1,1,2 on a real event, 1,1,1 on a test event.
    const raters = [ids.users.f1, ids.users.f2, ids.users.f3];
    await db.review.createMany({
      data: [
        ...raters.map((userId, i) => ({
          eventId: ids.events.rated,
          userId,
          rating: i === 2 ? 2 : 1,
        })),
        ...raters.map((userId) => ({ eventId: ids.events.testRated, userId, rating: 1 })),
      ],
    });
    const platform = new PlatformFeedbackService(db as never, access as never, config);
    const dashboard = await new FeedbackDashboardService(db as never, platform).dashboard({
      from: new Date(NOW.getTime() - 24 * HOUR),
      to: new Date(NOW.getTime() + HOUR),
    });
    const lowest = dashboard.ratings.lowestRated.map((e) => e.eventId);
    expect(lowest).toContain(ids.events.rated);
    expect(lowest).not.toContain(ids.events.testRated);
    const mineComments = dashboard.eventChanges.comments.filter((c) => c.comment.includes(tag));
    expect(mineComments).toHaveLength(1);
    expect(mineComments[0]).toMatchObject({ action: 'CANCEL', reason: 'LOW_SALES' });
    expect(
      dashboard.eventChanges.reasons.find((r) => r.reason === 'LOW_SALES')?.count,
    ).toBeGreaterThanOrEqual(1);
    expect(
      dashboard.accountDeletions.reasons.find((r) => r.reason === 'TOO_MANY_EMAILS')?.count,
    ).toBeGreaterThanOrEqual(1);
    expect(dashboard.platform.answered).toBeGreaterThanOrEqual(1);
    expect(dashboard.trend.length).toBeGreaterThanOrEqual(1);
  });

  it('caps admin messages per recipient, audits each, and lists them in the history', async () => {
    if (!guard()) return;
    const reader = ids.users.reader;
    const admin = { id: ids.users.admin } as never;
    // Stands in for NotificationService: writes the Notification row in the caller's transaction.
    const notifications = {
      send: jest.fn(async (input: Record<string, unknown>, tx: Client) => {
        await tx.notification.create({
          data: {
            userId: input.userId,
            type: input.type,
            channel: 'email',
            toEmail: input.toEmail,
            payload: input.payload,
            status: 'SENT',
          },
        });
      }),
    };
    const service = new AdminMessageService(
      db as never,
      notifications as never,
      new NotificationTemplateService(),
      new AuditService(db as never),
      undefined,
      config,
    );
    const sends = await Promise.allSettled(
      Array.from({ length: ADMIN_MESSAGES_PER_RECIPIENT_PER_DAY + 2 }, (_, i) =>
        service.send(admin, reader, {
          subject: `Hello {name} ${i}`,
          body: 'Hi {name},\n\nThanks.',
        }),
      ),
    );
    expect(sends.filter((s) => s.status === 'fulfilled')).toHaveLength(
      ADMIN_MESSAGES_PER_RECIPIENT_PER_DAY,
    );
    expect(
      sends
        .filter((s) => s.status === 'rejected')
        .map((s) => (s as PromiseRejectedResult).reason.status),
    ).toEqual([429, 429]);
    expect(
      await db.auditLog.count({ where: { action: 'ADMIN_MESSAGE_SENT', entityId: reader } }),
    ).toBe(ADMIN_MESSAGES_PER_RECIPIENT_PER_DAY);

    const history = await service.historyForUser(admin, reader);
    expect(history.items).toHaveLength(ADMIN_MESSAGES_PER_RECIPIENT_PER_DAY);
    expect(history.items[0]).toMatchObject({ type: 'ADMIN_MESSAGE', status: 'SENT' });
    expect(history.items[0].subject).toMatch(/^Hello reader \d$/);
    expect(
      await db.auditLog.count({
        where: { action: 'ADMIN_VIEWED_COMMUNICATIONS', entityId: reader },
      }),
    ).toBe(1);
  });

  it('holds the per-admin daily cap when one admin sends in parallel (review: lock per admin)', async () => {
    if (!guard()) return;
    const recipients: string[] = [];
    for (let i = 0; i < ADMIN_MESSAGES_PER_ADMIN_PER_DAY + 3; i += 1) {
      recipients.push(
        (
          await db.user.create({
            data: {
              email: `cap${i}+${suffix}@example.test`,
              passwordHash: 'x',
              fullName: `Cap ${i}`,
            },
          })
        ).id,
      );
    }
    Object.assign(ids.users, Object.fromEntries(recipients.map((id, i) => [`cap${i}`, id])));
    const service = new AdminMessageService(
      db as never,
      writingNotifications() as never,
      new NotificationTemplateService(),
      new AuditService(db as never),
      undefined,
      config,
    );
    const admin = { id: ids.users.busyAdmin } as never;
    const sends = await Promise.allSettled(
      recipients.map((id) => service.send(admin, id, { subject: 'Hi', body: 'Hello {name}' })),
    );
    expect(sends.filter((s) => s.status === 'fulfilled')).toHaveLength(
      ADMIN_MESSAGES_PER_ADMIN_PER_DAY,
    );
    expect(
      await db.auditLog.count({
        where: { actorUserId: ids.users.busyAdmin, action: 'ADMIN_MESSAGE_SENT' },
      }),
    ).toBe(ADMIN_MESSAGES_PER_ADMIN_PER_DAY);
  }, 60_000);

  it("an organizer's history shows only messages about that organizer, since the person joined", async () => {
    if (!guard()) return;
    const member = ids.users.teamMember;
    const joinedAt = new Date(NOW.getTime() - 10 * 24 * HOUR);
    await db.organizationMember.create({
      data: {
        organizationId: ids.org,
        userId: member,
        role: 'ORGANIZER_MANAGER',
        createdAt: joinedAt,
      },
    });
    await db.organizationMember.create({
      data: { organizationId: ids.otherOrg, userId: member, role: 'ORGANIZER_MANAGER' },
    });
    const note = (payload: Record<string, unknown>, type = 'PAYOUT_READY', createdAt = NOW) =>
      db.notification.create({
        data: { userId: member, type, channel: 'email', payload, status: 'SENT', createdAt },
      });
    const mine = [
      await note({ organizationId: ids.org, payoutId: 'p1' }),
      await note({ eventId: ids.events.rated }, 'EVENT_APPROVED'),
      await note(
        { organizationId: ids.org, messageId: 'm1', subject: 'About your payouts', body: 'x' },
        'ADMIN_MESSAGE',
      ),
    ].map((n: { id: string }) => n.id);
    // Not this organizer's: the other team, the other team's event, a personal admin letter,
    // and anything from before the person joined.
    await note({ organizationId: ids.otherOrg, payoutId: 'p2' });
    await note({ eventId: ids.events.listingB }, 'EVENT_APPROVED');
    await note({ messageId: 'm2', subject: 'Personal', body: 'x' }, 'ADMIN_MESSAGE');
    await note(
      { organizationId: ids.org, payoutId: 'p0' },
      'PAYOUT_READY',
      new Date(joinedAt.getTime() - HOUR),
    );

    const service = new AdminMessageService(
      db as never,
      writingNotifications() as never,
      new NotificationTemplateService(),
      new AuditService(db as never),
      undefined,
      config,
    );
    const history = await service.historyForOrganization({ id: ids.users.admin } as never, ids.org);
    expect(history.items.map((i) => i.id).sort()).toEqual([...mine].sort());
    expect(history.items.every((i) => i.recipientName === 'teamMember Person')).toBe(true);

    // Writing from the organizer page files the message under the organizer...
    await service.send({ id: ids.users.admin } as never, member, {
      subject: 'From the organizer page',
      body: 'Hi {name}',
      organizationId: ids.org,
    });
    const after = await service.historyForOrganization({ id: ids.users.admin } as never, ids.org);
    expect(after.items.some((i) => i.subject === 'From the organizer page')).toBe(true);
    // ...and only for somebody on that team.
    await expect(
      service.send({ id: ids.users.admin } as never, ids.users.reader, {
        subject: 'x',
        body: 'y',
        organizationId: ids.org,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

/** Stands in for NotificationService: writes the Notification row in the caller's transaction. */
function writingNotifications() {
  return {
    send: jest.fn(async (input: Record<string, unknown>, tx: Client) => {
      await tx.notification.create({
        data: {
          userId: input.userId,
          type: input.type,
          channel: 'email',
          toEmail: input.toEmail,
          payload: input.payload,
          status: 'SENT',
        },
      });
    }),
  };
}
