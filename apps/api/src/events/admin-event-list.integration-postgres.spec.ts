/*
  ── WHY EVERY QUERY HERE CARRIES ONE OF ITS OWN SCOPES ──────────────────────────────
  Other spec files write events in India and the United States "now", in parallel with this one,
  so a count over the whole Event table is a moving target. Every query below is narrowed by
  something only this file's rows have - the run's suffix in the title (searched), one of its own
  organizers, or one of its own city names - and then combined with the filters under test. The
  answer can then be compared EXACTLY, ids and order, with what the fixture says it must be. The
  shows are all in 2031, a year no other file dates anything in.
*/
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { marketSpellings } from '@eticketsgo/shared-types';
import { EventsService } from './events.service';
import { AdminGroupingService } from '../admin/admin-grouping.service';
import { storedCountryMarket } from '../admin/country-filter';
import type { AdminEventListQuery, AdminEventSort } from './admin-event-list';

/**
 * integration-real-postgres - the admin event list at a thousand events.
 *
 * ── WHAT THIS PROVES THAT THE UNIT SPEC CANNOT ─────────────────────────────────────
 *  - Every combination of search, organizer, city, country, status, show-date window and grouped
 *    country scope returns EXACTLY the events the fixture says it should - no more, no fewer -
 *    computed here in plain TypeScript from the rows as they were written.
 *  - The status tab counts match those same expectations, status by status, in one query.
 *  - Paging through any filter in any order visits every matching event once: no duplicate and
 *    no gap at a page boundary, including across ties (many events share an edit time, and many
 *    have no show or no sales at all).
 *  - The grouped country summary adds up to the list under the same filters, and each chip's
 *    count is the list's total when that chip is chosen.
 *  - It is fast enough: each list and count call over the thousand is timed, and held to a
 *    deliberately generous bound so a shared CI runner cannot make it flaky. The timings are
 *    printed so a regression is visible long before it fails.
 *
 * Writes only rows it creates (40 organizers, 120 venues, 1,000 events and their sessions and
 * stock) and deletes them after. Skips (never fabricates a pass) when no database is reachable.
 */
function loadDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const p of ['../../../.env', '../../../../.env']) {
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

// Lower-case letters and digits only, so ids and titles order the same under any collation.
const suffix = `ael${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const ORGS = 40;
const VENUES_PER_ORG = 3;
const EVENTS = 1_000;
/** Spellings on purpose: two of India, two of the US, a value naming no market, and none. */
const COUNTRIES = [
  'India',
  'IN',
  'United States',
  'usa',
  'Canada',
  'New Zealand',
  'Atlantis',
  null,
];
const CITIES = 12;
const STATUSES = [
  'PUBLISHED',
  'PUBLISHED',
  'UNDER_REVIEW',
  'DRAFT',
  'PUBLISHED',
  'PAUSED',
  'CANCELLED',
  'COMPLETED',
  'SOLD_OUT',
  'ARCHIVED',
] as const;
const CATEGORIES = ['Music', 'Comedy', 'Theatre', 'Sports', 'Workshop'];
const WORDS = ['alpha', 'Bravo', 'charlie', 'Delta', 'echo', 'Foxtrot', 'golf'];
const DAY = 86_400_000;
const YEAR_START = Date.UTC(2031, 0, 1);
/** Generous on purpose: a shared CI runner is slow and noisy. Typical is far below. */
const MAX_MS = 3_000;

interface Fixture {
  id: string;
  title: string;
  organizationId: string;
  orgName: string;
  city: string;
  country: string | null;
  category: string;
  status: string;
  updatedAt: Date;
  sessions: Date[];
  sold: number;
}

const pad = (n: number, w = 4) => String(n).padStart(w, '0');
const cityName = (k: number) => `sccity${pad(k, 2)}${suffix}`;

describe('integration-real-postgres: admin event list at 1,000 events', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let events: EventsService;
  let grouping: AdminGroupingService;

  const orgIds: string[] = [];
  const venueIds: string[] = [];
  const fixture: Fixture[] = [];
  const timings: Record<string, number[]> = {};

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
    const none = {} as never;
    events = new EventsService(db as never, none, none, none, none, none, none);
    grouping = new AdminGroupingService(db as never);

    const orgs = Array.from({ length: ORGS }, (_, o) => ({
      id: `${suffix}o${pad(o, 2)}`,
      name: `SC Org ${pad(o, 2)} ${suffix}`,
      slug: `${suffix}-org-${o}`,
    }));
    await db.organization.createMany({ data: orgs });
    orgIds.push(...orgs.map((o) => o.id));

    /*
      Three venues per organizer. Some cities are stored with stray spaces or in capitals, which
      the city filter must still match - "SCCITY03... " is the same city as "sccity03...".
    */
    const venues: { id: string; organizationId: string; city: string; country: string | null }[] =
      [];
    for (let o = 0; o < ORGS; o++) {
      for (let j = 0; j < VENUES_PER_ORG; j++) {
        const k = (o * VENUES_PER_ORG + j) % CITIES;
        const stored = j === 1 ? ` ${cityName(k).toUpperCase()} ` : cityName(k);
        venues.push({
          id: `${suffix}v${pad(o, 2)}${j}`,
          organizationId: orgs[o].id,
          city: stored,
          country: COUNTRIES[(o + j) % COUNTRIES.length],
        });
      }
    }
    await db.venue.createMany({
      data: venues.map((v) => ({ ...v, name: `SC Venue ${v.id}` })),
    });
    venueIds.push(...venues.map((v) => v.id));

    const sessions: { id: string; eventId: string; startsAt: Date; endsAt: Date }[] = [];
    const ticketTypes: {
      id: string;
      eventSessionId: string;
      name: string;
      priceMinor: number;
      quantityTotal: number;
    }[] = [];
    const inventory: { ticketTypeId: string; quantityTotal: number; quantitySold: number }[] = [];
    const rows = [];
    for (let i = 0; i < EVENTS; i++) {
      const o = (i * 7) % ORGS;
      const venue = venues[o * VENUES_PER_ORG + (i % VENUES_PER_ORG)];
      const id = `${suffix}e${pad(i)}`;
      const title = `${WORDS[i % WORDS.length]} ${pad((i * 37) % EVENTS)} ${suffix}`;
      // Ties on purpose: three events share each edit instant.
      const updatedAt = new Date(Date.UTC(2030, 5, 1) + Math.floor(i / 3) * 60_000);
      // 0 to 3 shows: a quarter of the events have none, which must sort last either way.
      const starts = Array.from(
        { length: i % 4 },
        (_, k) => new Date(YEAR_START + ((i * 13 + k * 45) % 360) * DAY + (i % 24) * 3_600_000),
      );
      starts.forEach((startsAt, k) => {
        const sid = `${id}s${k}`;
        sessions.push({
          id: sid,
          eventId: id,
          startsAt,
          endsAt: new Date(startsAt.getTime() + 7_200_000),
        });
        if (k === 0 && i % 5 !== 0) {
          // Stock on the first show of most events; sales vary so "sold" has a real order.
          ticketTypes.push({
            id: `${sid}t`,
            eventSessionId: sid,
            name: 'General',
            priceMinor: 50_000,
            quantityTotal: 500,
          });
          inventory.push({
            ticketTypeId: `${sid}t`,
            quantityTotal: 500,
            quantitySold: (i * 31) % 97,
          });
        }
      });
      const status = STATUSES[(i * 3) % STATUSES.length];
      rows.push({
        id,
        organizationId: orgs[o].id,
        venueId: venue.id,
        title,
        slug: `${id}-slug`,
        category: CATEGORIES[i % CATEGORIES.length],
        status,
        updatedAt,
      });
      fixture.push({
        id,
        title,
        organizationId: orgs[o].id,
        orgName: orgs[o].name,
        city: venue.city,
        country: venue.country,
        category: CATEGORIES[i % CATEGORIES.length],
        status,
        updatedAt,
        sessions: starts,
        sold: starts.length > 0 && i % 5 !== 0 ? inventory[inventory.length - 1].quantitySold : 0,
      });
    }
    await db.event.createMany({ data: rows });
    await db.eventSession.createMany({ data: sessions });
    await db.ticketType.createMany({ data: ticketTypes });
    await db.ticketInventory.createMany({ data: inventory });
  }, 300_000);

  afterAll(async () => {
    if (!db || !available) return;
    const eventIds = fixture.map((f) => f.id);
    const sessionWhere = { eventSession: { eventId: { in: eventIds } } };
    await db.ticketInventory.deleteMany({ where: { ticketType: sessionWhere } }).catch(() => {});
    await db.ticketType.deleteMany({ where: sessionWhere }).catch(() => {});
    await db.eventSession.deleteMany({ where: { eventId: { in: eventIds } } }).catch(() => {});
    await db.event.deleteMany({ where: { id: { in: eventIds } } }).catch(() => {});
    await db.venue.deleteMany({ where: { id: { in: venueIds } } }).catch(() => {});
    await db.organization.deleteMany({ where: { id: { in: orgIds } } }).catch(() => {});
    // eslint-disable-next-line no-console
    console.log(
      '[admin-event-list] timings (ms, min/median/max): ' +
        Object.entries(timings)
          .map(([k, v]) => {
            const s = [...v].sort((a, b) => a - b);
            return `${k} ${s[0]}/${s[Math.floor(s.length / 2)]}/${s[s.length - 1]} (n=${s.length})`;
          })
          .join('; '),
    );
    await db.$disconnect();
  }, 300_000);

  const guard = () => {
    if (!available) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] test skipped - DB unavailable');
      return false;
    }
    return true;
  };

  async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const t0 = Date.now();
    const out = await fn();
    const ms = Date.now() - t0;
    (timings[label] ??= []).push(ms);
    expect(ms).toBeLessThan(MAX_MS);
    return out;
  }

  /* ── The expectation, written out independently of the SQL ─────────────────────── */

  type Filters = Omit<AdminEventListQuery, 'page' | 'pageSize' | 'sort' | 'dir'>;

  function countryMatches(stored: string | null, code: string): boolean {
    return stored !== null && marketSpellings(code).includes(stored.toLowerCase());
  }

  function matches(f: Fixture, q: Filters, opts: { includeArchived?: boolean } = {}): boolean {
    if (q.status && f.status !== q.status) return false;
    // An archived event is put away: only its own tab (a status filter) lists it.
    if (!q.status && !opts.includeArchived && f.status === 'ARCHIVED') return false;
    if (q.q) {
      const needle = q.q.toLowerCase();
      if (![f.title, f.orgName, f.city].some((v) => v.toLowerCase().includes(needle))) return false;
    }
    if (q.country && !countryMatches(f.country, q.country)) return false;
    if (q.organizationId && f.organizationId !== q.organizationId) return false;
    if (q.city && f.city.trim().toLowerCase() !== q.city.trim().toLowerCase()) return false;
    if (q.from || q.to) {
      const lo = q.from ? Date.parse(`${q.from}T00:00:00Z`) : -Infinity;
      const hi = q.to ? Date.parse(`${q.to}T00:00:00Z`) + DAY : Infinity;
      if (!f.sessions.some((s) => s.getTime() >= lo && s.getTime() < hi)) return false;
    }
    if (q.groupBy === 'organizer' && q.groupKey !== undefined && f.organizationId !== q.groupKey) {
      return false;
    }
    if (
      q.groupBy === 'city' &&
      q.groupKey !== undefined &&
      f.city.trim().toLowerCase() !== q.groupKey.trim().toLowerCase()
    ) {
      return false;
    }
    if (q.groupBy === 'category' && q.groupKey !== undefined && f.category !== q.groupKey) {
      return false;
    }
    if (q.groupBy === 'status' && q.groupKey !== undefined && f.status !== q.groupKey) return false;
    if (q.groupBy === 'country' && q.groupKey !== undefined) {
      if (q.groupKey === '__none__') {
        if (f.country !== null) return false;
      } else {
        const market = storedCountryMarket(q.groupKey);
        if (market ? !countryMatches(f.country, market) : f.country !== q.groupKey) return false;
      }
    }
    return true;
  }

  function sortKey(f: Fixture, sort: AdminEventSort): number | string | null {
    switch (sort) {
      case 'date':
        return f.sessions.length ? Math.min(...f.sessions.map((s) => s.getTime())) : null;
      case 'title':
        return f.title.toLowerCase();
      case 'updated':
        return f.updatedAt.getTime();
      case 'sold':
        // An event with sessions but no stock sums to 0 in SQL; one with no session at all too.
        return f.sold;
    }
  }

  function expected(q: Filters, sort: AdminEventSort, dir: 'asc' | 'desc'): string[] {
    const sign = dir === 'asc' ? 1 : -1;
    return fixture
      .filter((f) => matches(f, q))
      .sort((a, b) => {
        const ka = sortKey(a, sort);
        const kb = sortKey(b, sort);
        // NULLS LAST in both directions, then the id in the same direction.
        if (ka === null && kb !== null) return 1;
        if (kb === null && ka !== null) return -1;
        if (ka !== null && kb !== null && ka !== kb) return (ka < kb ? -1 : 1) * sign;
        return (a.id < b.id ? -1 : 1) * sign;
      })
      .map((f) => f.id);
  }

  /** Every page of one query, joined. */
  async function allPages(
    q: Filters,
    sort: AdminEventSort,
    dir: 'asc' | 'desc',
    pageSize: number,
  ): Promise<{ ids: string[]; totals: number[] }> {
    const ids: string[] = [];
    const totals: number[] = [];
    for (let page = 1; ; page++) {
      const res = await timed(`list:${sort}`, () =>
        events.adminList({ ...q, page, pageSize, sort, dir }),
      );
      totals.push(res.meta.total);
      ids.push(...res.data.map((e) => e.id));
      if (page >= res.meta.totalPages) break;
    }
    return { ids, totals };
  }

  /* ── The combinations ──────────────────────────────────────────────────────────── */

  const ORG_A = () => `${suffix}o07`;
  const ORG_B = () => `${suffix}o12`;
  /** Each scope is something only this run's rows can match. */
  const scopes = (): [string, Filters][] => [
    ['search', { q: suffix }],
    ['organizer', { organizationId: ORG_A() }],
    ['city', { city: `  ${cityName(3).toUpperCase()}` }],
    ['organizer+city', { organizationId: ORG_B(), city: cityName(0) }],
  ];
  const COUNTRY_FILTERS = [undefined, 'IN', 'US', 'CA', 'NZ'];
  const STATUS_FILTERS = [undefined, 'PUBLISHED', 'UNDER_REVIEW', 'CANCELLED'];
  const WINDOWS: { from?: string; to?: string }[] = [
    {},
    { from: '2031-03-01', to: '2031-03-31' },
    { from: '2031-09-15' },
    { to: '2031-02-10' },
  ];

  it('the fixture spreads across every dimension, so no combination is trivially empty', () => {
    if (!guard()) return;
    expect(fixture).toHaveLength(EVENTS);
    expect(new Set(fixture.map((f) => f.organizationId)).size).toBe(ORGS);
    expect(new Set(fixture.map((f) => f.status)).size).toBeGreaterThanOrEqual(8);
    expect(new Set(fixture.map((f) => f.country)).size).toBe(COUNTRIES.length);
    expect(new Set(fixture.map((f) => f.city.trim().toLowerCase())).size).toBe(CITIES);
    expect(fixture.filter((f) => f.sessions.length === 0).length).toBe(EVENTS / 4);
  });

  it('every combination of filters returns exactly the expected events, and the tab counts agree', async () => {
    if (!guard()) return;
    let combos = 0;
    let nonEmpty = 0;
    for (const [, scope] of scopes()) {
      for (const country of COUNTRY_FILTERS) {
        for (const window of WINDOWS) {
          const base: Filters = { ...scope, ...(country ? { country } : {}), ...window };

          // The tabs: one grouped count for this filter set, compared status by status.
          const counted = await timed('status-counts', () => events.adminStatusCounts(base));
          const want: Record<string, number> = {};
          for (const f of fixture.filter((x) => matches(x, base, { includeArchived: true }))) {
            want[f.status] = (want[f.status] ?? 0) + 1;
          }
          for (const [status, n] of Object.entries(counted.counts)) {
            expect([status, n]).toEqual([status, want[status] ?? 0]);
          }
          // "All" leaves archived events out; the Archived tab has its own number.
          expect(counted.total).toBe(
            Object.entries(want)
              .filter(([status]) => status !== 'ARCHIVED')
              .reduce((a, [, b]) => a + b, 0),
          );

          for (const status of STATUS_FILTERS) {
            const q: Filters = { ...base, ...(status ? { status: status as never } : {}) };
            const want = expected(q, 'updated', 'desc');
            const got = await allPages(q, 'updated', 'desc', 100);
            expect(got.ids).toEqual(want);
            expect(new Set(got.totals)).toEqual(new Set([want.length]));
            if (status) expect(want.length).toBe(counted.counts[status as 'PUBLISHED']);
            combos += 1;
            if (want.length > 0) nonEmpty += 1;
          }
        }
      }
    }
    /*
        The matrix is worth something only if a good part of it selects real rows. One organizer
        has 25 events, so organizer x country x window x status is often rightly empty - and an
        empty answer that is EXPECTED to be empty is a test too - but not most of the time.
      */
    expect(combos).toBe(4 * COUNTRY_FILTERS.length * WINDOWS.length * STATUS_FILTERS.length);
    expect(nonEmpty).toBeGreaterThan(combos / 4);
  }, 600_000);

  it.each([
    ['date', 'asc'],
    ['date', 'desc'],
    ['title', 'asc'],
    ['title', 'desc'],
    ['updated', 'asc'],
    ['updated', 'desc'],
    ['sold', 'desc'],
    ['sold', 'asc'],
  ] as const)(
    'pages through all 1,000 by %s %s: every event once, in order, at an odd page size',
    async (sort, dir) => {
      if (!guard()) return;
      const q: Filters = { q: suffix };
      const want = expected(q, sort, dir);
      // Every event but the archived ones, which only their own tab lists.
      const listed = fixture.filter((f) => f.status !== 'ARCHIVED').length;
      expect(listed).toBeGreaterThan(EVENTS * 0.8);
      expect(want).toHaveLength(listed);
      const got = await allPages(q, sort, dir, 37);
      expect(new Set(got.ids).size).toBe(listed);
      expect(got.ids).toEqual(want);
      expect(new Set(got.totals)).toEqual(new Set([listed]));
    },
    300_000,
  );

  it('a grouped country chip selects the same events as its count says, beside every filter', async () => {
    if (!guard()) return;
    for (const extra of [{}, { status: 'PUBLISHED' }, { from: '2031-03-01', to: '2031-06-30' }]) {
      const filters = { q: suffix, ...extra } as Filters;
      const summary = await timed('grouped:country', () =>
        grouping.grouped('events', 'country', filters as never),
      );
      const listTotal = (await events.adminList({ ...filters, page: 1, pageSize: 1 })).meta.total;
      expect(summary.groups.reduce((n, g) => n + g.count, 0)).toBe(listTotal);
      // India's two spellings are one chip; "Atlantis" and "no country" are chips of their own.
      for (const g of summary.groups) {
        const groupKey = g.key ?? '__none__';
        const q: Filters = { ...filters, groupBy: 'country', groupKey };
        const want = expected(q, 'updated', 'desc');
        const page = await events.adminList({ ...q, page: 1, pageSize: 100 });
        expect([g.label, page.meta.total]).toEqual([g.label, g.count]);
        expect([g.label, page.meta.total]).toEqual([g.label, want.length]);
        expect(page.data.map((e) => e.id)).toEqual(want.slice(0, 100));
      }
      expect(summary.groups.map((g) => g.key)).toEqual(
        expect.arrayContaining(['IN', 'US', 'CA', 'NZ', 'Atlantis', null]),
      );
    }
  }, 300_000);

  it('grouping by organizer, city, category or status: paged groups cover every event once, each count matches its list', async () => {
    if (!guard()) return;
    const DIMENSIONS = ['organizer', 'city', 'category', 'status'] as const;
    for (const groupBy of DIMENSIONS) {
      for (const extra of [{}, { status: 'PUBLISHED' }, { from: '2031-03-01', to: '2031-06-30' }]) {
        if (groupBy === 'status' && 'status' in extra) continue;
        const filters = { q: suffix, ...extra } as Filters;
        const listTotal = (await events.adminList({ ...filters, page: 1, pageSize: 1 })).meta.total;
        // Every page of groups, 7 at a time: an odd size, so the last page is partial.
        const groups: { key: string | null; label: string; count: number }[] = [];
        let totalGroups = 0;
        for (let page = 1; ; page++) {
          const res = await timed(`grouped:${groupBy}`, () =>
            grouping.grouped('events', groupBy, filters as never, { page, pageSize: 7 }),
          );
          totalGroups = res.totalGroups ?? 0;
          groups.push(...res.groups);
          if (res.groups.length < 7) break;
        }
        expect([groupBy, groups.length]).toEqual([groupBy, totalGroups]);
        // No group twice, and the counts add up to the list.
        expect(new Set(groups.map((g) => g.key)).size).toBe(groups.length);
        expect([groupBy, groups.reduce((n, g) => n + g.count, 0)]).toEqual([groupBy, listTotal]);
        // Largest first.
        const counts = groups.map((g) => g.count);
        expect(counts).toEqual([...counts].sort((a, b) => b - a));
        // Each group, opened, lists exactly its own events.
        for (const g of groups) {
          const q: Filters = { ...filters, groupBy, groupKey: g.key ?? '__none__' } as Filters;
          const want = expected(q, 'updated', 'desc');
          const page = await events.adminList({ ...q, page: 1, pageSize: 100 });
          expect([groupBy, g.label, page.meta.total]).toEqual([groupBy, g.label, g.count]);
          expect([groupBy, g.label, page.meta.total]).toEqual([groupBy, g.label, want.length]);
          expect(page.data.map((e) => e.id)).toEqual(want.slice(0, 100));
        }
      }
    }
  }, 600_000);

  it('the rows carry price, stock and dates for the page they are on', async () => {
    if (!guard()) return;
    const page = await events.adminList({ q: suffix, page: 1, pageSize: 50, sort: 'sold' });
    const byId = new Map(fixture.map((f) => [f.id, f]));
    for (const row of page.data) {
      const f = byId.get(row.id)!;
      expect(row.ticketing.sold ?? 0).toBe(f.sold);
      expect(row.sessionCount).toBe(f.sessions.length);
      expect(row.organization.id).toBe(f.organizationId);
    }
  });

  it('the organizer type-ahead finds the organizers of this run, ten at most, with their counts', async () => {
    if (!guard()) return;
    const found = await timed('organizers', () => events.adminOrganizerLookup({ q: suffix }));
    expect(found).toHaveLength(10);
    expect(found.every((o) => o.name.endsWith(suffix))).toBe(true);
    const one = await events.adminOrganizerLookup({ q: `SC Org 07 ${suffix}` });
    expect(one).toEqual([
      expect.objectContaining({
        id: ORG_A(),
        eventCount: fixture.filter((f) => f.organizationId === ORG_A()).length,
      }),
    ]);
  });
});
