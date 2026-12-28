import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformFeedbackService } from './platform-feedback.service';
import { ALL_RATINGS } from './retention-rules';
import { startOfUtcDay as dayFloor } from './exit-feedback';

/** Events need this many ratings before they can appear in "lowest rated". */
export const LOWEST_RATED_MIN_COUNT = 3;
const LIST_LIMIT = 10;
const COMMENT_LIMIT = 20;

/** The support kinds counted as support traffic, as opposed to exit feedback. */
const SUPPORT_KINDS = [
  'CONTACT',
  'BUG',
  'FEATURE',
  'GENERAL',
  'COMPLAINT',
  'CSAT',
  'ORGANIZER_CSAT',
];

export interface ReasonCount {
  reason: string;
  count: number;
}

/**
 * The admin Feedback page: every signal in one place, for one date range.
 *
 *   - Event ratings: average and count, and the lowest-rated events (at least three ratings).
 *   - Organizer platform feedback: NPS and average (PlatformFeedbackService).
 *   - Why people deleted their account, and why organizers cancelled, deleted or paused events:
 *     reason counts, most common first, with the latest comments.
 *   - Support traffic: submissions per kind, and how many are still open.
 *   - A weekly trend of the same signals.
 *
 * Test-marked events are left out wherever an event is involved (ratings, event changes).
 * Read only, aggregates and comments only: no names or addresses (deletion feedback has none
 * to give, and event-change comments are shown with the organizer, not the team member).
 */
@Injectable()
export class FeedbackDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly platform: PlatformFeedbackService,
  ) {}

  async dashboard(range: { from: Date; to: Date }) {
    const { from, to } = range;
    const [
      ratings,
      lowestRated,
      platform,
      deletionReasons,
      deletionComments,
      changeReasons,
      changeComments,
      support,
      trend,
    ] = await Promise.all([
      this.prisma.$queryRaw<{ average: number | null; count: number }[]>`
        SELECT ROUND(AVG(v."rating")::numeric, 1)::float8 AS average, COUNT(*)::int AS count
        FROM ${ALL_RATINGS} v
        JOIN "Event" e ON e."id" = v."eventId"
        WHERE e."testMarkedAt" IS NULL
          AND v."createdAt" >= ${from} AND v."createdAt" <= ${to}`,
      this.prisma.$queryRaw<
        {
          eventId: string;
          title: string;
          organizationName: string;
          average: number;
          count: number;
        }[]
      >`
        SELECT e."id" AS "eventId", e."title", o."name" AS "organizationName",
               ROUND(AVG(v."rating")::numeric, 1)::float8 AS average, COUNT(*)::int AS count
        FROM ${ALL_RATINGS} v
        JOIN "Event" e ON e."id" = v."eventId"
        JOIN "Organization" o ON o."id" = e."organizationId"
        WHERE e."testMarkedAt" IS NULL
          AND v."createdAt" >= ${from} AND v."createdAt" <= ${to}
        GROUP BY e."id", e."title", o."name"
        HAVING COUNT(*) >= ${LOWEST_RATED_MIN_COUNT}
        ORDER BY AVG(v."rating") ASC, COUNT(*) DESC
        LIMIT ${LIST_LIMIT}`,
      this.platform.adminList(range, 0),
      this.prisma.$queryRaw<{ reason: string; audience: string; count: number }[]>`
        SELECT COALESCE(f."metadata"->>'reason', 'OTHER') AS reason,
               COALESCE(f."metadata"->>'audience', 'CUSTOMER') AS audience,
               COUNT(*)::int AS count
        FROM "Feedback" f
        WHERE f."kind" = 'ACCOUNT_DELETION'
          AND f."createdAt" >= ${dayFloor(from)} AND f."createdAt" <= ${to}
        GROUP BY 1, 2`,
      this.prisma.feedback.findMany({
        where: {
          kind: 'ACCOUNT_DELETION',
          createdAt: { gte: dayFloor(from), lte: to },
          message: { not: '' },
        },
        orderBy: { createdAt: 'desc' },
        take: COMMENT_LIMIT,
        select: { subject: true, message: true, createdAt: true, metadata: true },
      }),
      this.prisma.$queryRaw<{ action: string; reason: string; count: number }[]>`
        SELECT COALESCE(f."metadata"->>'action', 'CANCEL') AS action,
               COALESCE(f."metadata"->>'reason', 'OTHER') AS reason,
               COUNT(*)::int AS count
        FROM "Feedback" f
        LEFT JOIN "Event" e ON e."id" = f."metadata"->>'eventId'
        WHERE f."kind" = 'EVENT_CHANGE'
          AND e."testMarkedAt" IS NULL
          AND f."createdAt" >= ${from} AND f."createdAt" <= ${to}
        GROUP BY 1, 2`,
      this.prisma.$queryRaw<
        {
          id: string;
          action: string;
          reason: string;
          comment: string;
          eventTitle: string | null;
          organizationName: string | null;
          createdAt: Date;
        }[]
      >`
        SELECT f."id", COALESCE(f."metadata"->>'action', 'CANCEL') AS action,
               COALESCE(f."metadata"->>'reason', 'OTHER') AS reason,
               f."message" AS comment,
               COALESCE(e."title", f."metadata"->>'eventTitle') AS "eventTitle",
               o."name" AS "organizationName", f."createdAt"
        FROM "Feedback" f
        LEFT JOIN "Event" e ON e."id" = f."metadata"->>'eventId'
        LEFT JOIN "Organization" o ON o."id" = f."organizationId"
        WHERE f."kind" = 'EVENT_CHANGE'
          AND e."testMarkedAt" IS NULL
          AND f."message" <> ''
          AND f."createdAt" >= ${from} AND f."createdAt" <= ${to}
        ORDER BY f."createdAt" DESC
        LIMIT ${COMMENT_LIMIT}`,
      this.prisma.$queryRaw<{ kind: string; total: number; open: number }[]>`
        SELECT f."kind"::text AS kind, COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE f."status" <> 'CLOSED')::int AS open
        FROM "Feedback" f
        WHERE f."kind"::text IN (${Prisma.join(SUPPORT_KINDS)})
          AND f."createdAt" >= ${from} AND f."createdAt" <= ${to}
        GROUP BY 1`,
      this.trend(range),
    ]);

    const r = ratings[0] ?? { average: null, count: 0 };
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      ratings: {
        average: r.average === null ? null : Number(r.average),
        count: Number(r.count),
        lowestRated: lowestRated.map((e) => ({
          ...e,
          average: Number(e.average),
          count: Number(e.count),
        })),
        lowestRatedMinCount: LOWEST_RATED_MIN_COUNT,
      },
      platform: {
        answered: platform.answered,
        dismissed: platform.dismissed,
        average: platform.average,
        nps: platform.nps,
      },
      accountDeletions: {
        total: deletionReasons.reduce((n, row) => n + Number(row.count), 0),
        byAudience: {
          CUSTOMER: sumWhere(deletionReasons, (row) => row.audience !== 'ORGANIZER'),
          ORGANIZER: sumWhere(deletionReasons, (row) => row.audience === 'ORGANIZER'),
        },
        reasons: rankReasons(deletionReasons),
        // No id: the row is anonymous, and its id is nobody's business on a screen.
        comments: deletionComments.map((c) => ({
          reason: c.subject ?? 'OTHER',
          comment: c.message,
          day: c.createdAt,
          audience:
            (c.metadata as { audience?: string } | null)?.audience === 'ORGANIZER'
              ? 'ORGANIZER'
              : 'CUSTOMER',
        })),
      },
      eventChanges: {
        total: changeReasons.reduce((n, row) => n + Number(row.count), 0),
        byAction: {
          CANCEL: sumWhere(changeReasons, (row) => row.action === 'CANCEL'),
          DELETE: sumWhere(changeReasons, (row) => row.action === 'DELETE'),
          PAUSE: sumWhere(changeReasons, (row) => row.action === 'PAUSE'),
        },
        reasons: rankReasons(changeReasons),
        comments: changeComments,
      },
      support: {
        total: support.reduce((n, row) => n + Number(row.total), 0),
        open: support.reduce((n, row) => n + Number(row.open), 0),
        byKind: support
          .map((row) => ({ kind: row.kind, total: Number(row.total), open: Number(row.open) }))
          .sort((a, b) => b.total - a.total),
      },
      trend,
    };
  }

  /** One row per week (Monday, UTC) in the range: ratings, deletions, event changes, support. */
  private async trend(range: { from: Date; to: Date }) {
    const { from, to } = range;
    const rows = await this.prisma.$queryRaw<
      {
        week: Date;
        ratings: number;
        average: number | null;
        deletions: number;
        eventChanges: number;
        support: number;
      }[]
    >`
      WITH weeks AS (
        SELECT generate_series(
          date_trunc('week', ${from}::timestamp),
          date_trunc('week', ${to}::timestamp),
          interval '1 week'
        ) AS week
      ),
      r AS (
        SELECT date_trunc('week', v."createdAt") AS week, COUNT(*)::int AS n,
               ROUND(AVG(v."rating")::numeric, 1)::float8 AS average
        FROM ${ALL_RATINGS} v JOIN "Event" e ON e."id" = v."eventId"
        WHERE e."testMarkedAt" IS NULL AND v."createdAt" >= ${from} AND v."createdAt" <= ${to}
        GROUP BY 1
      ),
      f AS (
        SELECT date_trunc('week', f."createdAt") AS week,
               COUNT(*) FILTER (WHERE f."kind" = 'ACCOUNT_DELETION')::int AS deletions,
               COUNT(*) FILTER (WHERE f."kind" = 'EVENT_CHANGE' AND e."testMarkedAt" IS NULL)::int
                 AS changes,
               COUNT(*) FILTER (WHERE f."kind"::text IN (${Prisma.join(SUPPORT_KINDS)}))::int
                 AS support
        FROM "Feedback" f
        LEFT JOIN "Event" e ON e."id" = f."metadata"->>'eventId'
        WHERE f."createdAt" >= ${dayFloor(from)} AND f."createdAt" <= ${to}
        GROUP BY 1
      )
      SELECT w.week, COALESCE(r.n, 0) AS ratings, r.average,
             COALESCE(f.deletions, 0) AS deletions, COALESCE(f.changes, 0) AS "eventChanges",
             COALESCE(f.support, 0) AS support
      FROM weeks w
      LEFT JOIN r ON r.week = w.week
      LEFT JOIN f ON f.week = w.week
      ORDER BY w.week ASC`;
    return rows.map((row) => ({
      week: row.week,
      ratings: Number(row.ratings),
      average: row.average === null ? null : Number(row.average),
      deletions: Number(row.deletions),
      eventChanges: Number(row.eventChanges),
      support: Number(row.support),
    }));
  }
}

function sumWhere<T extends { count: number }>(rows: T[], pick: (row: T) => boolean): number {
  return rows.filter(pick).reduce((n, row) => n + Number(row.count), 0);
}

/** Reason counts merged across the other columns, most common first: the recurring reasons. */
function rankReasons(rows: { reason: string; count: number }[]): ReasonCount[] {
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(row.reason, (totals.get(row.reason) ?? 0) + Number(row.count));
  return [...totals.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}
