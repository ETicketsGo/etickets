import { z } from 'zod';
import { EventStatus } from '@prisma/client';
import { marketSpellings } from '@eticketsgo/shared-types';
import { paginationSchema } from '@eticketsgo/validation';
import { EVENT_FROM, filterConditions } from '../admin/admin-grouping.service';
import {
  GROUP_KEY_NONE,
  groupScopeFields,
  groupScopeWhere,
  type GroupScope,
} from '../admin/group-scope';
import { countryFilterField, storedCountryMarket } from '../admin/country-filter';
import { dayField, idField, refineDateOrder } from '../admin/list-filters';

/**
 * The admin event list at the size of a real platform: thousands of organizers, tens of
 * thousands of events.
 *
 * ── WHAT WAS WRONG WITH IT ─────────────────────────────────────────────────────────
 * "Group by organizer" drew every organizer as a chip above the table. Nineteen chips at 76
 * events was already a wall; at a thousand organizers it is a page that is all chips and no list.
 * Filtering by one organizer is a SEARCH, not a grouping, so the console now finds an organizer
 * by typing (`GET /admin/events/organizers`) and the summary keeps only the grouping that stays
 * small - country, one chip per market.
 *
 * The status tabs also counted only one queue ("Awaiting review"), with a whole list call per
 * count. They are now one grouped count (`statusCounts`), under every filter but the status.
 *
 * ── ONE `WHERE`, IN SQL, FOR THE LIST, ITS COUNTS AND ITS SUMMARY ──────────────────
 * The list used to filter with a Prisma `where` while the grouped summary above it filtered with
 * hand-written SQL, and the two were held together only by an integration test. Sorting by show
 * date or by tickets sold needs SQL anyway - Prisma cannot order a row by an aggregate of its
 * grandchildren - so the page of ids is now chosen by the SAME `filterConditions` the summary
 * uses, plus the grouped scope below. Three readers, one definition: the summary's chips, the
 * tab counts and the pager cannot disagree about which events match. Prisma then loads the
 * fifteen chosen rows by id, which is the part it is good at.
 *
 * ── WHAT THE DATE FILTER MEANS ─────────────────────────────────────────────────────
 * "From 1 Dec to 7 Dec" selects an event with AT LEAST ONE SHOW STARTING in that window - whole
 * UTC days, both included, the same day rule as every other admin date filter (`list-filters.ts`).
 * Not "the first show is in the window": a run from November to January is on in December, and a
 * moderator asking what is on that week expects to see it. Any session counts, cancelled or not,
 * because those are the sessions the "When" column shows.
 *
 * Every value is a positional parameter. The only text that reaches the SQL is chosen from the
 * constant tables in this file and `admin-grouping.service.ts`.
 */

/** What the list can be ordered by. Each one is a single indexed or per-event expression. */
export const ADMIN_EVENT_SORTS = ['date', 'title', 'updated', 'sold'] as const;
export type AdminEventSort = (typeof ADMIN_EVENT_SORTS)[number];

/*
  `date` is the FIRST session's start, the date the "When" column leads with. `sold` is the same
  sum of the inventory counters the "Tickets" column shows. Both are correlated subqueries per
  matching event, served by the `EventSession.eventId` index; the integration spec times them at
  a thousand events.
*/
const ORDER: Record<AdminEventSort, string> = {
  date: '(SELECT MIN(es."startsAt") FROM "EventSession" es WHERE es."eventId" = e.id)',
  title: 'LOWER(e.title)',
  updated: 'e."updatedAt"',
  sold:
    '(SELECT COALESCE(SUM(i."quantitySold"), 0) FROM "TicketInventory" i ' +
    'JOIN "TicketType" t ON t.id = i."ticketTypeId" ' +
    'JOIN "EventSession" s ON s.id = t."eventSessionId" WHERE s."eventId" = e.id)',
};

export interface AdminEventFilters extends GroupScope {
  status?: EventStatus;
  q?: string;
  /** ISO alpha-2, already validated. */
  country?: string;
  organizationId?: string;
  city?: string;
  /** `YYYY-MM-DD`, UTC, inclusive: at least one show starts on or after this day. */
  from?: string;
  /** `YYYY-MM-DD`, UTC, inclusive: at least one show starts on or before this day. */
  to?: string;
  /** `'true'`: only events a super admin flagged as a test ("Test events" filter). */
  test?: 'true' | 'false';
  /** Count ARCHIVED rows too when no status is chosen (the tab counts only). */
  includeArchived?: boolean;
}

export interface AdminEventListQuery extends AdminEventFilters {
  page: number;
  pageSize: number;
  sort?: AdminEventSort;
  dir?: 'asc' | 'desc';
}

/** The filters, as both the list and the tab counts read them from the URL. */
const filterFields = {
  q: z.string().trim().max(200).optional(),
  // Scope to one row of the grouped summary. See `admin/group-scope.ts`.
  ...groupScopeFields,
  // Every spelling of one market, by ISO code. See `admin/country-filter.ts`.
  country: countryFilterField,
  organizationId: idField,
  city: z.string().trim().max(120).optional(),
  from: dayField,
  to: dayField,
  // "Test events": `test=true` keeps only events a super admin flagged as a test.
  test: z.enum(['true', 'false']).optional(),
};

/*
  Built from the shared pagination schema minus its free-text `sortBy`, so the page size keeps the
  same 1-100 bound as every other admin list while the order is one of four words, refused with a
  400 otherwise rather than silently ignored.
*/
export const adminEventListQuerySchema = paginationSchema
  .omit({ sortBy: true, sortDir: true })
  .extend({
    status: z.nativeEnum(EventStatus).optional(),
    ...filterFields,
    sort: z.enum(ADMIN_EVENT_SORTS).optional(),
    dir: z.enum(['asc', 'desc']).optional(),
  })
  .superRefine(refineDateOrder);

/** The tab counts take every filter except the status, which is what they count by. */
export const adminEventCountsQuerySchema = z.object(filterFields).superRefine(refineDateOrder);

/**
 * The order a list opens in when nobody chose one.
 *
 * The review queue is first come, first served: the event that has waited longest is on top, so
 * a reviewer working down the list reaches the oldest submission first. Every other view is the
 * most recently edited first.
 */
export function defaultOrder(status: EventStatus | undefined): {
  sort: AdminEventSort;
  dir: 'asc' | 'desc';
} {
  return status === EventStatus.UNDER_REVIEW
    ? { sort: 'updated', dir: 'asc' }
    : { sort: 'updated', dir: 'desc' };
}

/**
 * The `ORDER BY` for a page. The event id breaks every tie, in the same direction, so two events
 * edited in the same millisecond - or two with no show at all - keep their places from one page
 * to the next and no event is shown twice or skipped. An event with no show and no sales sorts
 * last whichever way the list is turned.
 */
export function orderSql(sort: AdminEventSort, dir: 'asc' | 'desc'): string {
  const d = dir === 'asc' ? 'ASC' : 'DESC';
  return `ORDER BY ${ORDER[sort]} ${d} NULLS LAST, e.id ${d}`;
}

/**
 * One group of the grouped summary, as SQL - the same rows `groupScopeWhere('events', ...)`
 * selects in Prisma, which the organizer's own page still uses.
 *
 * `groupScopeWhere` is called first purely for its refusals: an unknown grouping, or a key with
 * no grouping, is a 400 here exactly as it was when the list was a Prisma query.
 */
function groupScopeConditions(scope: GroupScope, params: unknown[]): string[] {
  groupScopeWhere('events', scope);
  if (!scope.groupBy || scope.groupKey === undefined) return [];
  const key = scope.groupKey === GROUP_KEY_NONE ? null : scope.groupKey;
  if (scope.groupBy === 'organizer') {
    // Every event has an organizer, so the "no value" organizer group is empty.
    if (key === null) return ['FALSE'];
    params.push(key);
    return [`e."organizationId" = $${params.length}`];
  }
  // The same expressions the grouped summary keys these groups by (admin-grouping.service.ts).
  if (scope.groupBy === 'city') {
    if (key === null) return [`NULLIF(LOWER(TRIM(v.city)), '') IS NULL`];
    params.push(key.trim().toLowerCase());
    return [`LOWER(TRIM(v.city)) = $${params.length}`];
  }
  if (scope.groupBy === 'category') {
    if (key === null) return ['FALSE'];
    params.push(key);
    return [`e.category = $${params.length}`];
  }
  if (scope.groupBy === 'status') {
    if (key === null) return ['FALSE'];
    params.push(key);
    return [`e.status::text = $${params.length}`];
  }
  // Country: a market is every spelling of it, an unknown value is itself, null is "not recorded".
  if (key === null) return ['v.country IS NULL'];
  const market = storedCountryMarket(key);
  if (market) {
    params.push(marketSpellings(market));
    return [`LOWER(v.country) = ANY($${params.length}::text[])`];
  }
  params.push(key);
  return [`v.country = $${params.length}`];
}

/**
 * The `WHERE` for the list (with `status`) or for the tab counts (`status` left out by the
 * caller), and its parameters.
 */
export function adminEventWhere(filters: AdminEventFilters): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const conditions = [
    ...filterConditions(
      'events',
      {
        status: filters.status,
        q: filters.q || undefined,
        country: filters.country,
        organizationId: filters.organizationId,
        city: filters.city,
        from: filters.from,
        to: filters.to,
        test: filters.test,
        includeArchived: filters.includeArchived,
      },
      params,
    ),
    // After the filters, so the scope narrows them and cannot be widened by a search.
    ...groupScopeConditions(filters, params),
  ];
  return { sql: conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '', params };
}

/** The statement that picks one page of event ids, and the one that counts every match. */
export function adminEventPageSql(query: AdminEventListQuery): {
  pageSql: string;
  pageParams: unknown[];
  countSql: string;
  countParams: unknown[];
  sort: AdminEventSort;
  dir: 'asc' | 'desc';
} {
  const where = adminEventWhere(query);
  const fallback = defaultOrder(query.status);
  const sort = query.sort ?? fallback.sort;
  // A chosen sort with no direction reads the way a person expects: soonest show first, A to Z,
  // most recent edit first, most sold first.
  const natural = sort === 'date' || sort === 'title' ? 'asc' : 'desc';
  const dir = query.dir ?? (query.sort ? natural : fallback.dir);
  const pageParams = [...where.params, query.pageSize, (query.page - 1) * query.pageSize];
  const limit = pageParams.length - 1;
  const offset = pageParams.length;
  return {
    pageSql: `SELECT e.id FROM ${EVENT_FROM}${where.sql} ${orderSql(sort, dir)} LIMIT $${limit} OFFSET $${offset}`,
    pageParams,
    countSql: `SELECT COUNT(*)::bigint AS count FROM ${EVENT_FROM}${where.sql}`,
    countParams: where.params,
    sort,
    dir,
  };
}

/** How many events of each status match, under every filter but the status. */
export function adminEventStatusCountSql(filters: AdminEventFilters): {
  sql: string;
  params: unknown[];
} {
  const where = adminEventWhere({ ...filters, status: undefined, includeArchived: true });
  return {
    sql: `SELECT e.status::text AS status, COUNT(*)::bigint AS count FROM ${EVENT_FROM}${where.sql} GROUP BY 1`,
    params: where.params,
  };
}

/** Every status with a number, zero where none match, and the total across them. */
export function assembleStatusCounts(rows: { status: string; count: bigint | number }[]): {
  counts: Record<EventStatus, number>;
  total: number;
} {
  const counts = Object.fromEntries(Object.values(EventStatus).map((s) => [s, 0])) as Record<
    EventStatus,
    number
  >;
  let total = 0;
  for (const r of rows) {
    const n = Number(r.count);
    if (r.status in counts) counts[r.status as EventStatus] = n;
    // "All" is the operational list, which leaves archived events out; their tab has its own number.
    if (r.status !== EventStatus.ARCHIVED) total += n;
  }
  return { counts, total };
}
