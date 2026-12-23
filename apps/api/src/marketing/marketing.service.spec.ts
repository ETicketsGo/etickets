import { Prisma } from '@prisma/client';
import { MarketingService } from './marketing.service';
import { shapeShareRows } from './share-results';
import { checkApprovedWindow, checkPreferredDates, checkRejectReason } from './featured-rules';

const DAY = 24 * 3600_000;
const ORGANIZER = { id: 'u-org', roles: ['ORGANIZER_OWNER'] } as never;
const ADMIN = { id: 'u-admin', roles: ['SUPER_ADMIN'] } as never;

/** A tiny in-memory stand-in for the three tables the featured flow touches. */
function setup(opts: { eventStatus?: string; adminRoles?: string[]; adminStatus?: string } = {}) {
  const requests: any[] = [];
  const event: any = {
    id: 'ev1',
    title: 'Show',
    status: opts.eventStatus ?? 'PUBLISHED',
    featuredFrom: null,
    featuredUntil: null,
  };
  const users: Record<string, any> = {
    'u-admin': { roles: opts.adminRoles ?? ['SUPER_ADMIN'], status: opts.adminStatus ?? 'ACTIVE' },
    'u-org': { roles: ['ORGANIZER_OWNER'], status: 'ACTIVE' },
  };
  const matches = (r: any, w: any) => Object.entries(w).every(([k, v]) => r[k] === v);
  const prisma: any = {
    event: {
      findFirst: async ({ where }: any) =>
        where.id === event.id && where.organizationId === 'org1' ? event : null,
      update: async ({ data }: any) => Object.assign(event, data),
    },
    user: { findUnique: async ({ where }: any) => users[where.id] ?? null },
    featuredEventRequest: {
      create: async ({ data }: any) => {
        if (requests.some((r) => r.openEventId && r.openEventId === data.openEventId)) {
          throw new Prisma.PrismaClientKnownRequestError('dup', {
            code: 'P2002',
            clientVersion: 'x',
          });
        }
        const row = {
          id: `r${requests.length + 1}`,
          status: 'PENDING',
          decisionReason: null,
          approvedFrom: null,
          approvedUntil: null,
          decidedAt: null,
          createdAt: new Date(),
          ...data,
        };
        requests.push(row);
        return row;
      },
      findUnique: async ({ where }: any) => {
        const r = requests.find((x) => x.id === where.id);
        return r ? { ...r, event } : null;
      },
      findMany: async () => [...requests].reverse(),
      updateMany: async ({ where, data }: any) => {
        const hit = requests.filter((r) => matches(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      },
    },
  };
  prisma.$transaction = async (fn: any) => fn(prisma);
  const access = { assertMember: jest.fn(async () => undefined) };
  const audit = {
    record: jest.fn(async () => undefined),
    recordInTransaction: jest.fn(async () => undefined),
    afterCommit: jest.fn(),
  };
  const service = new MarketingService(prisma, access as never, audit as never);
  return { service, requests, event, access, audit };
}

describe('featured request lifecycle', () => {
  it('an organizer requests, and a second open request is refused', async () => {
    const { service, requests } = setup();
    const first = await service.requestFeatured(ORGANIZER, 'org1', 'ev1', { note: 'Launch week' });
    expect(first.status).toBe('PENDING');
    expect(requests[0].openEventId).toBe('ev1');
    await expect(service.requestFeatured(ORGANIZER, 'org1', 'ev1', {})).rejects.toMatchObject({
      status: 409,
    });
  });

  it('only a published event can be featured', async () => {
    const { service } = setup({ eventStatus: 'DRAFT' });
    await expect(service.requestFeatured(ORGANIZER, 'org1', 'ev1', {})).rejects.toMatchObject({
      status: 400,
    });
  });

  it('refuses an event that belongs to another organization', async () => {
    const { service } = setup();
    await expect(service.requestFeatured(ORGANIZER, 'other', 'ev1', {})).rejects.toMatchObject({
      status: 404,
    });
  });

  it('withdrawing frees the event for a new request', async () => {
    const { service } = setup();
    const r = await service.requestFeatured(ORGANIZER, 'org1', 'ev1', {});
    await service.withdrawFeatured(ORGANIZER, 'org1', 'ev1', r.id);
    await expect(service.withdrawFeatured(ORGANIZER, 'org1', 'ev1', r.id)).rejects.toMatchObject({
      status: 404,
    });
    await expect(service.requestFeatured(ORGANIZER, 'org1', 'ev1', {})).resolves.toBeTruthy();
  });

  it('approval sets the event window, is audited, and cannot be repeated', async () => {
    const { service, event, audit } = setup();
    const r = await service.requestFeatured(ORGANIZER, 'org1', 'ev1', {});
    const from = new Date(Date.now() + DAY);
    const until = new Date(Date.now() + 10 * DAY);
    await service.approve(ADMIN, r.id, { from, until });
    expect(event.featuredFrom).toEqual(from);
    expect(event.featuredUntil).toEqual(until);
    expect(audit.recordInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'FEATURED_APPROVED', actorUserId: 'u-admin' }),
    );
    await expect(service.approve(ADMIN, r.id, { from, until })).rejects.toMatchObject({
      status: 409,
    });
  });

  it('rejection needs a reason, shows it to the organizer, and does not feature the event', async () => {
    const { service, event } = setup();
    const r = await service.requestFeatured(ORGANIZER, 'org1', 'ev1', {});
    await expect(service.reject(ADMIN, r.id, 'no')).rejects.toMatchObject({ status: 400 });
    await service.reject(ADMIN, r.id, 'Not enough detail on the event page yet.');
    expect(event.featuredFrom).toBeNull();
    const seen = await service.featuredForEvent(ORGANIZER, 'org1', 'ev1');
    expect(seen.requests[0]).toMatchObject({
      status: 'REJECTED',
      decisionReason: 'Not enough detail on the event page yet.',
    });
    // The decision frees the event for a fresh request.
    await expect(service.requestFeatured(ORGANIZER, 'org1', 'ev1', {})).resolves.toBeTruthy();
  });

  it('cannot approve an event that has since been unpublished', async () => {
    const { service, event } = setup();
    const r = await service.requestFeatured(ORGANIZER, 'org1', 'ev1', {});
    event.status = 'PAUSED';
    await expect(
      service.approve(ADMIN, r.id, {
        from: new Date(Date.now() + DAY),
        until: new Date(Date.now() + 5 * DAY),
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('the Super Admin gate reads the role from the database', () => {
  it.each([
    ['an admin who is not a Super Admin', { adminRoles: ['ADMIN'] }],
    ['a Super Admin who has been suspended', { adminStatus: 'SUSPENDED' }],
  ])('refuses %s even though the session says SUPER_ADMIN', async (_n, o) => {
    const { service } = setup(o);
    await expect(service.adminList(ADMIN)).rejects.toMatchObject({ status: 403 });
    await expect(
      service.approve(ADMIN, 'r1', { from: new Date(), until: new Date(Date.now() + DAY) }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(service.reject(ADMIN, 'r1', 'a long enough reason')).rejects.toMatchObject({
      status: 403,
    });
  });

  it('an organizer cannot decide their own request', async () => {
    const { service } = setup();
    await expect(service.adminList(ORGANIZER)).rejects.toMatchObject({ status: 403 });
  });
});

describe('featured rules', () => {
  it('approved window: ordered, in the future, at most 90 days', () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const d = (n: number) => new Date(now.getTime() + n * DAY);
    expect(() => checkApprovedWindow(d(1), d(30), now)).not.toThrow();
    expect(() => checkApprovedWindow(d(5), d(5), now)).toThrow();
    expect(() => checkApprovedWindow(d(-10), d(-1), now)).toThrow();
    expect(() => checkApprovedWindow(d(1), d(100), now)).toThrow();
  });
  it('preferred dates and the reject reason', () => {
    expect(() => checkPreferredDates(null, null)).not.toThrow();
    expect(() =>
      checkPreferredDates(new Date(Date.now() + 5 * DAY), new Date(Date.now() + DAY)),
    ).toThrow();
    expect(checkRejectReason('  Too early to feature this one  ')).toBe(
      'Too early to feature this one',
    );
    expect(() => checkRejectReason('')).toThrow();
  });
});

describe('share rows', () => {
  it('collapses unlisted sources to untracked and never mixes currencies', () => {
    const rows = shapeShareRows([
      {
        eventId: 'e',
        eventTitle: 'E',
        source: 'qr',
        currency: 'USD',
        bookings: 2,
        tickets: 5,
        revenue: '4000',
      },
      {
        eventId: 'e',
        eventTitle: 'E',
        source: 'qr',
        currency: 'INR',
        bookings: 1,
        tickets: 1,
        revenue: 50000,
      },
      {
        eventId: 'e',
        eventTitle: 'E',
        source: 'evil',
        currency: 'USD',
        bookings: 1,
        tickets: 1,
        revenue: 100,
      },
      {
        eventId: 'e',
        eventTitle: 'E',
        source: null,
        currency: 'USD',
        bookings: 3,
        tickets: 3,
        revenue: 300,
      },
    ]);
    const usdNone = rows.find((r) => r.source === null && r.currency === 'USD');
    expect(usdNone).toMatchObject({ bookings: 4, tickets: 4, ticketRevenueMinor: 400 });
    expect(rows.find((r) => r.source === 'qr' && r.currency === 'INR')?.ticketRevenueMinor).toBe(
      50000,
    );
    expect(rows.find((r) => r.source === 'qr' && r.currency === 'USD')?.ticketRevenueMinor).toBe(
      4000,
    );
    expect(rows).toHaveLength(3);
  });
});
