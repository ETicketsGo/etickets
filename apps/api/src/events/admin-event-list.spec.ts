import 'reflect-metadata';
import { EventsService } from './events.service';
import {
  adminEventCountsQuerySchema,
  adminEventListQuerySchema,
  adminEventPageSql,
  adminEventStatusCountSql,
  assembleStatusCounts,
  orderSql,
} from './admin-event-list';

/**
 * The admin event list's query shape, against a mocked Prisma.
 *
 * ── WHAT THESE LOCK SHUT ───────────────────────────────────────────────────────────
 *  - Every filter reaches the SQL, numbered after the ones before it, so a combination of all of
 *    them is one `WHERE` with no parameter read twice or skipped.
 *  - The grouped scope is ANDed after the filters: a search cannot widen it.
 *  - The page is ordered with the event id as the last tie-break, in the same direction, so a
 *    page boundary never shows an event twice or loses one.
 *  - The tab counts are ONE grouped statement, under every filter except the status.
 *  - The organizer type-ahead never loads every organizer: two letters or an id, ten at most.
 *
 * Whether the SQL selects the right rows is proved against a real database in
 * `admin-event-list.integration-postgres.spec.ts`, with a thousand events.
 */

const ORG = 'org_abc123';

describe('the list query', () => {
  it('puts every filter in one WHERE, then the grouped scope, then the order and the page', () => {
    const q = adminEventPageSql({
      page: 3,
      pageSize: 25,
      status: 'PUBLISHED' as never,
      q: 'jazz',
      country: 'IN',
      organizationId: ORG,
      city: 'Pune',
      from: '2026-12-01',
      to: '2026-12-07',
      groupBy: 'country',
      groupKey: 'IN',
      sort: 'date',
      dir: 'desc',
    });

    expect(q.pageSql).toContain(
      'WHERE e.status::text = $1 AND (e.title ILIKE $2 OR o.name ILIKE $2 OR v.city ILIKE $2)' +
        ' AND LOWER(v.country) = ANY($3::text[]) AND e."organizationId" = $4' +
        ' AND LOWER(TRIM(v.city)) = LOWER($5)' +
        ' AND EXISTS (SELECT 1 FROM "EventSession" es WHERE es."eventId" = e.id' +
        ' AND es."startsAt" >= $6::timestamp AND es."startsAt" < $7::timestamp)' +
        ' AND LOWER(v.country) = ANY($8::text[])',
    );
    expect(q.pageSql).toContain(
      'ORDER BY (SELECT MIN(es."startsAt") FROM "EventSession" es WHERE es."eventId" = e.id) DESC NULLS LAST, e.id DESC',
    );
    expect(q.pageSql).toMatch(/LIMIT \$9 OFFSET \$10$/);
    expect(q.pageParams).toEqual([
      'PUBLISHED',
      '%jazz%',
      expect.arrayContaining(['india']),
      ORG,
      'Pune',
      '2026-12-01 00:00:00',
      '2026-12-08 00:00:00',
      expect.arrayContaining(['india']),
      25,
      50,
    ]);
    // The count reads the same WHERE and none of the paging parameters.
    expect(q.countSql).toContain(
      q.pageSql.slice(q.pageSql.indexOf(' WHERE '), q.pageSql.indexOf(' ORDER BY')),
    );
    expect(q.countParams).toEqual(q.pageParams.slice(0, -2));
  });

  it('narrows to one organizer group, and an unknown country value is matched as stored', () => {
    expect(
      adminEventPageSql({ page: 1, pageSize: 15, groupBy: 'organizer', groupKey: ORG }).countSql,
    ).toContain('e."organizationId" = $1');
    const unknown = adminEventPageSql({
      page: 1,
      pageSize: 15,
      groupBy: 'country',
      groupKey: 'Atlantis',
    });
    expect(unknown.countSql).toContain('v.country = $1');
    expect(unknown.countParams).toEqual(['Atlantis']);
    expect(
      adminEventPageSql({ page: 1, pageSize: 15, groupBy: 'country', groupKey: '__none__' })
        .countSql,
    ).toContain('v.country IS NULL');
  });

  it('refuses a group key with no grouping, and a grouping events do not have', () => {
    expect(() => adminEventPageSql({ page: 1, pageSize: 15, groupKey: ORG })).toThrow(
      /needs the groupBy/,
    );
    expect(() =>
      adminEventPageSql({ page: 1, pageSize: 15, groupBy: 'currency', groupKey: 'INR' }),
    ).toThrow(/cannot be grouped by currency/);
  });

  it('leaves only archived events out when nothing is filtered', () => {
    const q = adminEventPageSql({ page: 1, pageSize: 15 });
    expect(q.countSql).toContain("WHERE e.status::text <> 'ARCHIVED'");
    // The Archived tab asks by status, and then sees them.
    expect(adminEventPageSql({ page: 1, pageSize: 15, status: 'ARCHIVED' }).countSql).not.toContain(
      "<> 'ARCHIVED'",
    );
    expect(q.countParams).toEqual([]);
    expect(q.pageParams).toEqual([15, 0]);
  });

  it.each([
    [
      'date',
      'asc',
      '(SELECT MIN(es."startsAt") FROM "EventSession" es WHERE es."eventId" = e.id) ASC',
    ],
    ['title', 'asc', 'LOWER(e.title) ASC'],
    ['updated', 'desc', 'e."updatedAt" DESC'],
    ['sold', 'desc', 'SUM(i."quantitySold")'],
  ] as const)('sorts by %s, %s by default when chosen', (sort, dir, fragment) => {
    const q = adminEventPageSql({ page: 1, pageSize: 15, sort });
    expect(q.dir).toBe(dir);
    expect(q.pageSql).toContain(fragment);
    expect(q.pageSql).toContain(`NULLS LAST, e.id ${dir.toUpperCase()}`);
  });

  it('opens the review queue oldest edit first and everything else newest first', () => {
    expect(
      adminEventPageSql({ page: 1, pageSize: 15, status: 'UNDER_REVIEW' as never }),
    ).toMatchObject({
      sort: 'updated',
      dir: 'asc',
    });
    expect(adminEventPageSql({ page: 1, pageSize: 15 })).toMatchObject({
      sort: 'updated',
      dir: 'desc',
    });
  });

  it('matches %, _ and \\ in a search as themselves', () => {
    const q = adminEventPageSql({ page: 1, pageSize: 15, q: '100%_off\\' });
    expect(q.countParams).toEqual(['%100\\%\\_off\\\\%']);
  });

  it('only ever writes one of its own expressions into ORDER BY', () => {
    expect(orderSql('title', 'asc')).toBe('ORDER BY LOWER(e.title) ASC NULLS LAST, e.id ASC');
  });
});

describe('the query parameters', () => {
  const parse = (v: Record<string, unknown>) => adminEventListQuerySchema.safeParse(v);

  it('takes a sort from a fixed list and refuses anything else', () => {
    expect(parse({ sort: 'sold' }).success).toBe(true);
    expect(parse({ sort: 'e.title; DROP TABLE "Event"' }).success).toBe(false);
    expect(parse({ dir: 'sideways' }).success).toBe(false);
  });

  it('keeps the page size between 1 and 100', () => {
    expect(parse({ pageSize: '100' }).success).toBe(true);
    expect(parse({ pageSize: '101' }).success).toBe(false);
  });

  it('refuses a window that ends before it starts, and a day that does not exist', () => {
    expect(parse({ from: '2026-12-08', to: '2026-12-01' }).success).toBe(false);
    expect(parse({ from: '2026-02-30' }).success).toBe(false);
  });

  it('the counts take no status: the status is what they count by', () => {
    const r = adminEventCountsQuerySchema.safeParse({ status: 'PUBLISHED', city: 'Pune' });
    expect(r.success && 'status' in r.data).toBe(false);
  });
});

describe('the status tab counts', () => {
  it('is one grouped statement under every filter except the status', () => {
    const q = adminEventStatusCountSql({
      status: 'DRAFT' as never,
      organizationId: ORG,
      city: 'Pune',
    });
    expect(q.sql).toMatch(/^SELECT e\.status::text AS status, COUNT\(\*\)::bigint AS count FROM/);
    expect(q.sql).toMatch(/GROUP BY 1$/);
    expect(q.sql).not.toContain('e.status::text = ');
    expect(q.params).toEqual([ORG, 'Pune']);
  });

  it('gives every status a number, zero where nothing matches', () => {
    const r = assembleStatusCounts([
      { status: 'PUBLISHED', count: 7n },
      { status: 'UNDER_REVIEW', count: 2n },
    ]);
    expect(r.counts).toMatchObject({ PUBLISHED: 7, UNDER_REVIEW: 2, DRAFT: 0, CANCELLED: 0 });
    expect(r.total).toBe(9);
  });

  it('runs one query through the service', async () => {
    const $queryRawUnsafe = jest.fn().mockResolvedValue([{ status: 'PAUSED', count: 3n }]);
    const service = new EventsService(
      { $queryRawUnsafe } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const r = await service.adminStatusCounts({ country: 'US' });
    expect($queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(r.counts.PAUSED).toBe(3);
  });
});

describe('the organizer type-ahead', () => {
  function service(findMany: jest.Mock) {
    return new EventsService(
      { organization: { findMany } } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }

  it('does not list organizers until two letters are typed', async () => {
    const findMany = jest.fn();
    expect(await service(findMany).adminOrganizerLookup({ q: 'a' })).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('searches name and slug, only organizers with events, ten at most', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValue([{ id: ORG, name: 'Aurora', status: 'APPROVED', _count: { events: 4 } }]);
    const rows = await service(findMany).adminOrganizerLookup({ q: 'aur' });
    const args = findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      events: { some: {} },
      OR: [
        { name: { contains: 'aur', mode: 'insensitive' } },
        { slug: { contains: 'aur', mode: 'insensitive' } },
      ],
    });
    expect(args.take).toBe(10);
    expect(rows).toEqual([{ id: ORG, name: 'Aurora', status: 'APPROVED', eventCount: 4 }]);
  });

  it('counts only events that are not archived', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    await service(findMany).adminOrganizerLookup({ q: 'aur' });
    expect(findMany.mock.calls[0][0].select._count).toEqual({
      select: { events: { where: { status: { not: 'ARCHIVED' } } } },
    });
  });

  it('resolves a chosen id to its name', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    await service(findMany).adminOrganizerLookup({ id: ORG });
    expect(findMany.mock.calls[0][0].where).toEqual({ id: ORG });
  });
});
