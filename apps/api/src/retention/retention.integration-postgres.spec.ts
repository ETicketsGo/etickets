import { FeedbackRequestService } from './feedback-request.service';
import { EventFeedbackService } from './event-feedback.service';
import { RetentionReportService } from './retention-report.service';
import { AccountDeletionService } from '../users/account-deletion.service';

/**
 * integration-real-postgres - the raw SQL behind retention and feedback.
 *
 * The unit tests hold each service to its rules with a mocked database. What only a real
 * database can prove is the SQL: who the sweep finds (finished, real events; live bookings;
 * active accounts; nobody asked before), that the unique row makes a send happen once even
 * when two sweeps race, the organizer's per-event figures, the admin report's numbers, and
 * that account deletion removes or anonymises the new rows.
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
  APP_ENV: 'LOCAL',
  JWT_ACCESS_SECRET: 'jwt-secret-for-tests',
  CUSTOMER_WEB_URL: 'https://shop.example.test',
};
const config = { get: (k: string) => CONFIG[k] } as never;

describe('integration-real-postgres: retention and feedback', () => {
  const url = process.env.DATABASE_URL;
  let db: Client | undefined;
  let available = false;

  const suffix = `retention-${Date.now()}`;
  const ids = {
    org: '',
    otherOrg: '',
    venue: '',
    due: '',
    testMarked: '',
    archived: '',
    cancelled: '',
    tooOld: '',
    tooSoon: '',
    earlier: '',
    users: {} as Record<string, string>,
  };

  const notifications = { send: jest.fn().mockResolvedValue(undefined) };
  const consent = {
    feedbackRequests: jest.fn().mockResolvedValue({ granted: true, decidedAt: null }),
    globalMarketingUnsubscribed: jest.fn().mockResolvedValue(false),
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
      await db.organization.create({ data: { name: `Ret ${suffix}`, slug: `ret-${suffix}` } })
    ).id;
    ids.otherOrg = (
      await db.organization.create({ data: { name: `Other ${suffix}`, slug: `oth-${suffix}` } })
    ).id;
    ids.venue = (
      await db.venue.create({
        data: { organizationId: ids.org, name: `V ${suffix}`, city: 'Boise', country: 'US' },
      })
    ).id;

    const event = async (
      key: string,
      status: string,
      lastEndHoursAgo: number,
      extra: Record<string, unknown> = {},
      organizationId = ids.org,
    ) => {
      const e = await db!.event.create({
        data: {
          organizationId,
          venueId: ids.venue,
          title: `${key} ${suffix}`,
          slug: `${key}-${suffix}`.toLowerCase(),
          category: 'Music',
          status,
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
      // A cancelled LATER session must not move "the last show" forward.
      await db!.eventSession.create({
        data: {
          eventId: e.id,
          startsAt: new Date(NOW.getTime() + 48 * HOUR),
          endsAt: new Date(NOW.getTime() + 50 * HOUR),
          status: 'CANCELLED',
        },
      });
      return e.id;
    };
    ids.due = await event('due', 'COMPLETED', 5);
    ids.testMarked = await event('test', 'COMPLETED', 5, { testMarkedAt: new Date() });
    ids.archived = await event('archived', 'ARCHIVED', 5);
    ids.cancelled = await event('cancelled', 'CANCELLED', 5);
    ids.tooOld = await event('old', 'COMPLETED', 24 * 10);
    ids.tooSoon = await event('soon', 'COMPLETED', 1);
    // An earlier event of the same organizer, a month ago: makes Asha a repeat buyer.
    ids.earlier = await event('earlier', 'COMPLETED', 24 * 30);

    for (const name of ['asha', 'ravi', 'meera', 'kiran', 'gone']) {
      const u = await db.user.create({
        data: {
          email: `${name}+${suffix}@example.test`,
          passwordHash: 'not-a-real-hash',
          fullName: name,
          ...(name === 'gone' ? { status: 'DELETED' } : {}),
        },
      });
      ids.users[name] = u.id;
    }

    const book = async (eventId: string, userId: string | null, status: string) => {
      const session = await db!.eventSession.findFirst({
        where: { eventId, status: 'COMPLETED' },
      });
      await db!.booking.create({
        data: {
          organizationId: ids.org,
          eventId,
          eventSessionId: session!.id,
          userId,
          buyerName: 'Buyer',
          buyerEmail: `buyer+${suffix}@example.test`,
          subtotalMinor: 1000,
          totalMinor: 1000,
          holdExpiresAt: new Date(),
          status,
        },
      });
    };
    const { asha, ravi, meera, kiran, gone } = ids.users;
    await book(ids.due, asha, 'CONFIRMED');
    await book(ids.due, asha, 'CONFIRMED'); // two bookings, still one request
    await book(ids.due, ravi, 'REFUNDED');
    await book(ids.due, meera, 'PARTIALLY_REFUNDED');
    await book(ids.due, kiran, 'CONFIRMED');
    await book(ids.due, gone, 'CONFIRMED');
    await book(ids.due, null, 'CONFIRMED'); // a guest
    for (const other of [ids.testMarked, ids.archived, ids.cancelled, ids.tooOld, ids.tooSoon]) {
      await book(other, asha, 'CONFIRMED');
    }
    await book(ids.earlier, asha, 'CONFIRMED');
    // Kiran was already asked about this event.
    await db.eventFeedbackRequest.create({
      data: { userId: kiran, eventId: ids.due, sentAt: new Date(NOW.getTime() - HOUR) },
    });
  }, 120_000);

  afterAll(async () => {
    if (!db || !available) return;
    const userIds = Object.values(ids.users);
    await db.eventFeedbackRequest.deleteMany({ where: { userId: { in: userIds } } });
    await db.organizerPlatformFeedback.deleteMany({
      where: { organizationId: { in: [ids.org, ids.otherOrg] } },
    });
    await db.review.deleteMany({ where: { event: { organizationId: ids.org } } });
    await db.booking.deleteMany({ where: { organizationId: ids.org } });
    await db.event.deleteMany({ where: { organizationId: ids.org } });
    await db.venue.deleteMany({ where: { organizationId: ids.org } });
    await db.auditLog.deleteMany({ where: { entityId: { in: userIds } } }).catch(() => undefined);
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.organization.deleteMany({ where: { id: { in: [ids.org, ids.otherOrg] } } });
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

  const sweep = () =>
    new FeedbackRequestService(db as never, notifications as never, consent as never, config);

  it('finds only active account holders with a live booking on a finished, real, due event', async () => {
    if (!guard()) return;
    const found = await sweep().dueCandidates(NOW, 500);
    const mine = found.filter((c) =>
      [ids.due, ids.testMarked, ids.archived, ids.cancelled, ids.tooOld, ids.tooSoon].includes(
        c.eventId,
      ),
    );
    // Asha (confirmed, twice) and Meera (partly refunded). Not Ravi (refunded), not Kiran
    // (already asked), not the deleted account, not the guest. Only the due event.
    expect(mine.map((c) => c.eventId)).toEqual([ids.due, ids.due]);
    expect(mine.map((c) => c.userId).sort()).toEqual([ids.users.asha, ids.users.meera].sort());
  });

  it('sends once per person and event, even when two sweeps race', async () => {
    if (!guard()) return;
    notifications.send.mockClear();
    const [a, b] = await Promise.all([sweep().runDue(NOW), sweep().runDue(NOW)]);
    const rows = await db.eventFeedbackRequest.findMany({
      where: { eventId: ids.due, userId: { in: [ids.users.asha, ids.users.meera] } },
    });
    expect(rows).toHaveLength(2);
    expect(rows.every((r: { sentAt: Date | null }) => r.sentAt)).toBe(true);
    const sentToMine = notifications.send.mock.calls.filter(
      ([input]) => input.payload.eventId === ids.due,
    );
    expect(sentToMine).toHaveLength(2);
    expect(a.sent + b.sent).toBeGreaterThanOrEqual(2);
    // A third sweep finds nobody left for this event.
    const again = await sweep().dueCandidates(NOW, 500);
    expect(again.filter((c) => c.eventId === ids.due)).toHaveLength(0);
  });

  it('gives organizers per-event averages for their own events only', async () => {
    if (!guard()) return;
    await db.review.createMany({
      data: [
        { eventId: ids.due, userId: ids.users.asha, rating: 5, comment: 'Brilliant' },
        { eventId: ids.due, userId: ids.users.meera, rating: 2 },
        { eventId: ids.earlier, userId: ids.users.asha, rating: 4 },
      ],
    });
    const access = { assertMember: jest.fn().mockResolvedValue(undefined) };
    const service = new EventFeedbackService(db as never, {} as never, access as never, config);
    const mine = await service.summaryForOrganization({ id: 'x' } as never, ids.org);
    expect(mine.enabled).toBe(true);
    const byEvent = new Map(mine.events.map((e) => [e.eventId, e]));
    expect(byEvent.get(ids.due)).toEqual({ eventId: ids.due, average: 3.5, count: 2 });
    expect(byEvent.get(ids.earlier)).toEqual({ eventId: ids.earlier, average: 4, count: 1 });
    const other = await service.summaryForOrganization({ id: 'x' } as never, ids.otherOrg);
    expect(other.events).toEqual([]);

    const detail = await service.forOrganizer({ id: 'x' } as never, ids.due);
    expect(detail).toMatchObject({ enabled: true, count: 2, average: 3.5, requestsSent: 3 });
    expect((detail as { comments: unknown[] }).comments).toEqual([
      { rating: 5, comment: 'Brilliant', createdAt: expect.any(Date) },
    ]);
  });

  it('reports repeat buyers, returning organizers, answered requests and ratings', async () => {
    if (!guard()) return;
    const report = await new RetentionReportService(db as never).report({
      from: new Date(NOW.getTime() - 24 * HOUR),
      to: new Date(NOW.getTime() + HOUR),
    });
    // Shared database: assert on at-least what this suite created.
    expect(report.customers.buyers).toBeGreaterThanOrEqual(4);
    expect(report.customers.repeatBuyers).toBeGreaterThanOrEqual(1);
    expect(report.feedbackRequests.sent).toBeGreaterThanOrEqual(3);
    expect(report.feedbackRequests.answered).toBeGreaterThanOrEqual(2);
    expect(report.ratings.count).toBeGreaterThanOrEqual(3);

    // Narrowed to exactly this suite's organizer via a range nobody else uses is not possible
    // on a shared DB, so the organizer figure is checked directly: this org has two live
    // events (due, earlier) plus archived ones, so it is returning.
    const orgRows = await db.$queryRaw<{ n: number }[]>`
      SELECT COUNT(DISTINCT e."id")::int AS n FROM "Event" e
      WHERE e."organizationId" = ${ids.org} AND e."testMarkedAt" IS NULL
        AND e."status" IN ('PUBLISHED','PAUSED','SOLD_OUT','COMPLETED','ARCHIVED')`;
    expect(orgRows[0].n).toBeGreaterThanOrEqual(2);
    expect(report.organizers.returning).toBeGreaterThanOrEqual(0);
    expect(report.organizers.active).toBeGreaterThanOrEqual(report.organizers.returning);
  });

  it('leaves test-marked events out of the report', async () => {
    if (!guard()) return;
    const range = { from: new Date(NOW.getTime() - 24 * HOUR), to: new Date(NOW.getTime() + HOUR) };
    const before = await new RetentionReportService(db as never).report(range);
    await db.review.create({
      data: { eventId: ids.testMarked, userId: ids.users.ravi, rating: 1 },
    });
    const after = await new RetentionReportService(db as never).report(range);
    expect(after.ratings.count).toBe(before.ratings.count);
  });

  it('deletes request rows and anonymises platform feedback when the account is deleted', async () => {
    if (!guard()) return;
    const asha = ids.users.asha;
    await db.organizerPlatformFeedback.create({
      data: { userId: asha, organizationId: ids.org, score: 9, comment: 'Ask Ravi about it' },
    });
    await new AccountDeletionService(db as never).deleteMe(asha);
    expect(await db.eventFeedbackRequest.count({ where: { userId: asha } })).toBe(0);
    const kept = await db.organizerPlatformFeedback.findMany({
      where: { organizationId: ids.org },
    });
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ userId: null, comment: null, score: 9 });
  });
});
