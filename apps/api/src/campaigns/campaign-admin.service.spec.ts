import {
  CampaignAdminService,
  SES_THRESHOLDS,
  STREAM_SQL,
  audienceSummary,
  safeReason,
} from './campaign-admin.service';
import { adminListSchema } from './campaigns.schemas';

/**
 * The admin campaign console's queries, against a mocked Prisma: what each filter asks the
 * database for, that a page is a page of the database and not of a fetched list, that real
 * mail and simulator mail are never one number, and that nothing address-shaped is returned.
 * The SQL itself is exercised against Postgres in campaign-admin.integration-postgres.spec.ts.
 */

function prismaMock() {
  return {
    campaign: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    organization: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    event: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    campaignRecipient: { groupBy: jest.fn().mockResolvedValue([]) },
    campaignEvent: { findMany: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
}

const audit = { record: jest.fn() } as never;

/** The SQL text of a `$queryRaw` tagged-template call, parameters left out. */
function sqlOf(call: unknown[]): string {
  const first = call[0] as TemplateStringsArray | { strings?: string[] };
  return Array.isArray(first)
    ? first.join('?')
    : ((first as { strings?: string[] }).strings ?? []).join('?');
}

describe('CampaignAdminService.list', () => {
  it('pages in the database: skip and take from page and page size, total from count', async () => {
    const prisma = prismaMock();
    prisma.campaign.count.mockResolvedValue(312);
    const svc = new CampaignAdminService(prisma as never, audit);
    const out = await svc.list({ page: 3, pageSize: 50 });
    const args = prisma.campaign.findMany.mock.calls[0][0];
    expect(args.skip).toBe(100);
    expect(args.take).toBe(50);
    expect(args.where).toEqual({});
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    expect(out).toMatchObject({ total: 312, page: 3, pageSize: 50, totalPages: 7, items: [] });
    // No rows, no per-row figures asked for.
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('never selects recipients, content or the reply-to address', async () => {
    const prisma = prismaMock();
    const svc = new CampaignAdminService(prisma as never, audit);
    await svc.list({ page: 1, pageSize: 25 });
    const select = prisma.campaign.findMany.mock.calls[0][0].select;
    for (const k of ['content', 'replyTo', 'recipients', 'destination']) {
      expect(select).not.toHaveProperty(k);
    }
  });

  it('turns a search into campaign name, subject, id, and organizers whose name matches', async () => {
    const prisma = prismaMock();
    prisma.organization.findMany.mockResolvedValueOnce([{ id: 'org-1' }, { id: 'org-2' }]);
    const svc = new CampaignAdminService(prisma as never, audit);
    await svc.list({ q: '  Sunburn ', page: 1, pageSize: 25 });
    expect(prisma.organization.findMany.mock.calls[0][0]).toMatchObject({
      where: { name: { contains: 'Sunburn', mode: 'insensitive' } },
      select: { id: true },
    });
    const where = prisma.campaign.findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      AND: [
        {
          OR: [
            { id: 'Sunburn' },
            { name: { contains: 'Sunburn', mode: 'insensitive' } },
            { subject: { contains: 'Sunburn', mode: 'insensitive' } },
            { organizationId: { in: ['org-1', 'org-2'] } },
          ],
        },
      ],
    });
    // The count and the page read the same where, so the total is the total of THIS search.
    expect(prisma.campaign.count.mock.calls[0][0].where).toEqual(where);
  });

  it('filters by status, organizer, type, country (every spelling) and a UTC day window', async () => {
    const prisma = prismaMock();
    prisma.organization.findMany.mockResolvedValueOnce([{ id: 'org-in' }]);
    const svc = new CampaignAdminService(prisma as never, audit);
    await svc.list({
      status: 'COMPLETED',
      organizationId: 'org-in',
      type: 'OFFER',
      country: 'IN',
      from: '2026-10-01',
      to: '2026-10-31',
      page: 1,
      pageSize: 25,
    });
    const countryLookup = prisma.organization.findMany.mock.calls[0][0].where;
    expect(countryLookup.registeredCountry.mode).toBe('insensitive');
    expect(countryLookup.registeredCountry.in).toEqual(expect.arrayContaining(['in', 'india']));
    const range = {
      gte: new Date('2026-10-01T00:00:00.000Z'),
      lt: new Date('2026-11-01T00:00:00.000Z'),
    };
    expect(prisma.campaign.findMany.mock.calls[0][0].where).toEqual({
      AND: [
        { status: 'COMPLETED' },
        { organizationId: 'org-in' },
        { templateKey: 'OFFER' },
        { organizationId: { in: ['org-in'] } },
        {
          OR: [
            { startedAt: range },
            { startedAt: null, scheduledAt: range },
            { startedAt: null, scheduledAt: null, createdAt: range },
          ],
        },
      ],
    });
  });

  it('a country with no organizers matches no campaign rather than every campaign', async () => {
    const prisma = prismaMock();
    prisma.organization.findMany.mockResolvedValueOnce([]);
    const svc = new CampaignAdminService(prisma as never, audit);
    await svc.list({ country: 'CA', page: 1, pageSize: 25 });
    expect(prisma.campaign.findMany.mock.calls[0][0].where).toEqual({
      AND: [{ organizationId: { in: [] } }],
    });
  });

  it.each([
    ['scheduled', 'asc', [{ scheduledAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }]],
    ['started', 'desc', [{ startedAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }]],
    ['name', 'asc', [{ name: 'asc' }, { id: 'asc' }]],
    ['status', 'desc', [{ status: 'desc' }, { id: 'desc' }]],
    ['created', 'asc', [{ createdAt: 'asc' }, { id: 'asc' }]],
  ] as const)('sorts by %s %s in the database', async (sort, dir, orderBy) => {
    const prisma = prismaMock();
    const svc = new CampaignAdminService(prisma as never, audit);
    await svc.list({ sort, dir, page: 1, pageSize: 25 });
    expect(prisma.campaign.findMany.mock.calls[0][0].orderBy).toEqual(orderBy);
  });

  it('adds live per-campaign figures for the page only, with organizer, country and event', async () => {
    const prisma = prismaMock();
    prisma.campaign.count.mockResolvedValue(1);
    prisma.campaign.findMany.mockResolvedValue([
      {
        id: 'c1',
        organizationId: 'o1',
        name: 'Diwali',
        eventId: 'e1',
        audience: { sources: ['FOLLOWERS', 'NOT_A_SOURCE'], eventIds: ['e1'], cities: ['Pune'] },
        failureReason: 'MessageRejected: refused for someone@example.com',
      },
    ]);
    prisma.organization.findMany.mockResolvedValue([
      { id: 'o1', name: 'Pune Live', registeredCountry: 'IN' },
    ]);
    prisma.event.findMany.mockResolvedValue([{ id: 'e1', title: 'Diwali Night' }]);
    prisma.$queryRaw
      .mockResolvedValueOnce([
        {
          campaignId: 'c1',
          recipients: 10,
          skipped: 2,
          sent: 8,
          delivered: 7,
          bounced: 1,
          simulatorSent: 3,
        },
      ])
      .mockResolvedValueOnce([{ campaignId: 'c1', n: 4 }]);
    const svc = new CampaignAdminService(prisma as never, audit);
    const out = await svc.list({ page: 1, pageSize: 25 });
    const statsSql = sqlOf(prisma.$queryRaw.mock.calls[0]);
    expect(statsSql).toContain('FROM "CampaignRecipient" r');
    expect(statsSql).toContain('ANY(');
    expect(prisma.$queryRaw.mock.calls[0]).toContainEqual(['c1']);
    expect(out.items[0]).toMatchObject({
      organizationName: 'Pune Live',
      organizationCountry: 'IN',
      eventTitle: 'Diwali Night',
      failureReason: 'MessageRejected: refused for [address]',
      audience: { sources: ['FOLLOWERS'], eventCount: 1, cities: ['Pune'], savedSegment: false },
      stats: {
        recipients: 10,
        skipped: 2,
        sent: 8,
        delivered: 7,
        bounced: 1,
        complained: 0,
        simulatorSent: 3,
        uniqueClicks: 4,
      },
    });
    expect(out.items[0]).not.toHaveProperty('audience.eventIds');
  });

  it('classifies simulator mail by the masked domain, never by an address', async () => {
    const prisma = prismaMock();
    prisma.campaign.findMany.mockResolvedValue([{ id: 'c1', organizationId: 'o1', audience: {} }]);
    const svc = new CampaignAdminService(prisma as never, audit);
    await svc.list({ page: 1, pageSize: 25 });
    const call = prisma.$queryRaw.mock.calls[0];
    // The classification is one shared fragment, spliced into every query that splits streams.
    expect(call).toContain(STREAM_SQL);
    expect(STREAM_SQL.sql).toContain('lower(r."destinationMask") LIKE');
    expect(STREAM_SQL.values).toEqual(['%@simulator.amazonses.com']);
    expect(sqlOf(call) + STREAM_SQL.sql).not.toContain('"destination"');
  });
});

describe('CampaignAdminService.health', () => {
  const now = new Date('2026-11-18T12:00:00.000Z');

  it('keeps real SES mail and simulator mail apart, with the denominator named', async () => {
    const prisma = prismaMock();
    prisma.$queryRaw.mockResolvedValue([
      { stream: 'SIMULATOR', a30: 69, h30: 3, s30: 0, c30: 3, a7: 0, h7: 0, s7: 0, c7: 0 },
      { stream: 'SES', a30: 1000, h30: 12, s30: 4, c30: 0, a7: 200, h7: 2, s7: 1, c7: 0 },
      { stream: 'LOG', a30: 5, h30: 0, s30: 0, c30: 0, a7: 5, h7: 0, s7: 0, c7: 0 },
    ]);
    prisma.campaign.count.mockResolvedValue(1);
    const svc = new CampaignAdminService(prisma as never, audit);
    const h = await svc.health(now);
    expect(h.real.find((w) => w.days === 30)).toEqual({
      days: 30,
      accepted: 1000,
      hardBounced: 12,
      softBounced: 4,
      complained: 0,
      hardBounceRate: 0.012,
      complaintRate: 0,
    });
    expect(h.simulator.find((w) => w.days === 30)).toMatchObject({
      accepted: 69,
      hardBounced: 3,
      complained: 3,
    });
    expect(h.simulator.find((w) => w.days === 7)).toMatchObject({
      accepted: 0,
      hardBounceRate: null,
      complaintRate: null,
    });
    expect(h.logOnly).toEqual([
      { days: 7, accepted: 5 },
      { days: 30, accepted: 5 },
    ]);
    expect(h.thresholds).toEqual(SES_THRESHOLDS);
    expect(h.campaignsInFlight).toBe(1);
  });

  it('reads the windows from acceptance time, and bounces from the bounce events', async () => {
    const prisma = prismaMock();
    const svc = new CampaignAdminService(prisma as never, audit);
    const h = await svc.health(now);
    const call = prisma.$queryRaw.mock.calls[0];
    const sql = sqlOf(call);
    expect(sql).toContain('r."acceptedAt" >=');
    expect(sql).toContain(`e.type = 'BOUNCED'`);
    expect(sql).toContain(`'Permanent'`);
    expect(call).toContainEqual(new Date('2026-10-19T12:00:00.000Z'));
    expect(call).toContainEqual(new Date('2026-11-11T12:00:00.000Z'));
    // Nothing sent: no rate at all rather than 0%.
    expect(h.real[0]).toMatchObject({ accepted: 0, hardBounceRate: null, complaintRate: null });
  });
});

describe('CampaignAdminService.overview', () => {
  it('counts campaigns by status and emails by stream', async () => {
    const prisma = prismaMock();
    prisma.campaign.groupBy.mockResolvedValue([
      { status: 'COMPLETED', _count: { _all: 5 } },
      { status: 'CANCELLED', _count: { _all: 6 } },
      { status: 'PARTIALLY_FAILED', _count: { _all: 1 } },
    ]);
    prisma.$queryRaw.mockResolvedValue([
      { stream: 'SIMULATOR', recipients: 115, sent: 69, delivered: 66, bounced: 3, complained: 3 },
      { stream: 'NONE', recipients: 4, skipped: 4 },
    ]);
    const svc = new CampaignAdminService(prisma as never, audit);
    const o = await svc.overview(new Date('2026-11-18T00:00:00Z'));
    expect(o.campaigns).toEqual({
      total: 12,
      byStatus: { COMPLETED: 5, CANCELLED: 6, PARTIALLY_FAILED: 1 },
    });
    expect(o.emails.SIMULATOR).toMatchObject({ sent: 69, bounced: 3, complained: 3 });
    expect(o.emails.SES).toMatchObject({ sent: 0, bounced: 0, complained: 0 });
    expect(o.emails.NONE).toMatchObject({ recipients: 4, skipped: 4 });
  });
});

describe('CampaignAdminService.detail', () => {
  it('404s an unknown campaign', async () => {
    const prisma = prismaMock();
    const svc = new CampaignAdminService(prisma as never, audit);
    await expect(svc.detail('nope')).rejects.toMatchObject({ status: 404 });
  });

  it('returns counts, reasons and a whitelisted history; never an address or a person', async () => {
    const prisma = prismaMock();
    prisma.campaign.findUnique.mockResolvedValue({
      id: 'c1',
      organizationId: 'o1',
      eventId: null,
      name: 'Launch',
      audience: { sources: ['EVENT_BUYERS'], eventIds: ['e1', 'e2'], savedSegmentId: 's1' },
      failureReason: null,
      status: 'PARTIALLY_FAILED',
    });
    prisma.organization.findUnique.mockResolvedValue({
      id: 'o1',
      name: 'Org',
      registeredCountry: 'US',
    });
    prisma.$queryRaw
      .mockResolvedValueOnce([{ campaignId: 'c1', recipients: 3, sent: 2, failed: 1 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { code: 'Permanent', n: 2 },
        { code: 'Transient', n: 1 },
      ]);
    prisma.campaignRecipient.groupBy.mockResolvedValue([
      { lastError: 'MessageRejected: bad a.person@example.com', _count: { _all: 1 } },
      { lastError: null, _count: { _all: 2 } },
    ]);
    prisma.campaignEvent.findMany.mockResolvedValue([
      {
        id: 'h1',
        type: 'STATUS_CHANGED',
        actorUserId: 'u1',
        detail: {
          from: 'SENDING',
          to: 'PAUSED',
          action: 'ADMIN_PAUSE',
          reason: 'Spam reports',
          to_email: 'x@y.z',
        },
        occurredAt: new Date('2026-11-01T00:00:00Z'),
      },
      {
        id: 'h2',
        type: 'TEST_SENT',
        actorUserId: null,
        detail: { accepted: true, simulator: true, email: 'leak@example.com' },
        occurredAt: new Date('2026-10-01T00:00:00Z'),
      },
    ]);
    const svc = new CampaignAdminService(prisma as never, audit);
    const d = await svc.detail('c1');
    expect(prisma.campaignEvent.findMany.mock.calls[0][0].where).toMatchObject({
      campaignId: 'c1',
      recipientId: null,
    });
    expect(d.audience).toEqual({
      sources: ['EVENT_BUYERS'],
      eventCount: 2,
      cities: [],
      savedSegment: true,
    });
    expect(d.bounceKinds).toEqual({ permanent: 2, temporary: 1, unknown: 0 });
    expect(d.failureReasons).toEqual([
      { reason: 'No reason recorded', count: 2 },
      { reason: 'MessageRejected: bad [address]', count: 1 },
    ]);
    expect(d.history[0]).toEqual({
      id: 'h1',
      type: 'STATUS_CHANGED',
      byPerson: true,
      detail: { from: 'SENDING', to: 'PAUSED', action: 'ADMIN_PAUSE', reason: 'Spam reports' },
      occurredAt: new Date('2026-11-01T00:00:00Z'),
    });
    expect(d.history[1].detail).toEqual({ accepted: true, simulator: true });
    expect(JSON.stringify(d)).not.toMatch(/@example\.com|x@y\.z|actorUserId/);
  });
});

describe('helpers', () => {
  it('safeReason masks anything address-shaped', () => {
    expect(safeReason('Failed for a@b.co and <c@d.io>')).toBe(
      'Failed for [address] and <[address]>',
    );
    expect(safeReason(null)).toBeNull();
  });

  it('audienceSummary reads only known sources and never ids', () => {
    expect(audienceSummary(null)).toEqual({
      sources: [],
      eventCount: 0,
      cities: [],
      savedSegment: false,
    });
    expect(audienceSummary({ sources: 'FOLLOWERS' })).toMatchObject({ sources: [] });
  });

  it('the list query refuses an inverted window and a bad country, and caps the page size', () => {
    expect(adminListSchema.safeParse({ from: '2026-10-10', to: '2026-10-01' }).success).toBe(false);
    expect(adminListSchema.safeParse({ country: 'India' }).success).toBe(false);
    expect(adminListSchema.safeParse({ pageSize: '500' }).success).toBe(false);
    expect(adminListSchema.safeParse({ type: 'NOT_A_TYPE' }).success).toBe(false);
    expect(adminListSchema.parse({ country: 'in', page: '2' })).toMatchObject({
      country: 'IN',
      page: 2,
      pageSize: 25,
      sort: 'created',
      dir: 'desc',
    });
  });
});
