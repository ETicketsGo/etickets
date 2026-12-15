import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ALL_RATINGS } from './retention-rules';

/** A rate as a fraction 0-1, or null when there is nothing to divide by. */
function rate(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null;
}

export interface RetentionReport {
  from: string;
  to: string;
  customers: { buyers: number; repeatBuyers: number; repeatRate: number | null };
  organizers: { active: number; returning: number; returningRate: number | null };
  feedbackRequests: { sent: number; answered: number; answerRate: number | null };
  ratings: { average: number | null; count: number };
}

/**
 * The admin "Retention" report. Read only, aggregates only, test events left out everywhere.
 *
 * Definitions (also printed on the page):
 *   - Buyers: account holders with a live booking (confirmed or partly refunded) made in the
 *     period. Repeat buyers: those of them who have booked two or more different events, ever
 *     up to the end of the period.
 *   - Active organizers: organizations with a show in the period on an event that went live.
 *     Returning: those of them with two or more such events, ever up to the end of the period.
 *   - Feedback requests: "How was it?" emails sent in the period, and how many of those people
 *     have rated the event (by the email link or from the event page).
 *   - Ratings: event ratings written in the period.
 */
@Injectable()
export class RetentionReportService {
  constructor(private readonly prisma: PrismaService) {}

  async report(range: { from: Date; to: Date }): Promise<RetentionReport> {
    const { from, to } = range;
    const [customers, organizers, feedback, ratings] = await Promise.all([
      this.prisma.$queryRaw<{ buyers: number; repeat: number }[]>`
        WITH buyers AS (
          SELECT DISTINCT b."userId"
          FROM "Booking" b
          JOIN "Event" e ON e."id" = b."eventId"
          WHERE b."userId" IS NOT NULL
            AND b."status" IN ('CONFIRMED', 'PARTIALLY_REFUNDED')
            AND e."testMarkedAt" IS NULL
            AND b."createdAt" >= ${from} AND b."createdAt" <= ${to}
        ),
        history AS (
          SELECT b."userId", COUNT(DISTINCT b."eventId")::int AS events
          FROM "Booking" b
          JOIN "Event" e ON e."id" = b."eventId"
          JOIN buyers ON buyers."userId" = b."userId"
          WHERE b."status" IN ('CONFIRMED', 'PARTIALLY_REFUNDED')
            AND e."testMarkedAt" IS NULL
            AND b."createdAt" <= ${to}
          GROUP BY b."userId"
        )
        SELECT COUNT(*)::int AS buyers,
               COUNT(*) FILTER (WHERE events >= 2)::int AS repeat
        FROM history`,
      this.prisma.$queryRaw<{ active: number; returning: number }[]>`
        WITH live_events AS (
          SELECT e."id", e."organizationId"
          FROM "Event" e
          WHERE e."testMarkedAt" IS NULL
            AND e."status" IN ('PUBLISHED', 'PAUSED', 'SOLD_OUT', 'COMPLETED', 'ARCHIVED')
        ),
        active AS (
          SELECT DISTINCT le."organizationId"
          FROM live_events le
          JOIN "EventSession" s ON s."eventId" = le."id"
          WHERE s."status" <> 'CANCELLED'
            AND s."startsAt" >= ${from} AND s."startsAt" <= ${to}
        ),
        history AS (
          SELECT le."organizationId", COUNT(DISTINCT le."id")::int AS events
          FROM live_events le
          JOIN active a ON a."organizationId" = le."organizationId"
          WHERE EXISTS (
            SELECT 1 FROM "EventSession" s
            WHERE s."eventId" = le."id" AND s."status" <> 'CANCELLED' AND s."startsAt" <= ${to}
          )
          GROUP BY le."organizationId"
        )
        SELECT COUNT(*)::int AS active,
               COUNT(*) FILTER (WHERE events >= 2)::int AS returning
        FROM history`,
      this.prisma.$queryRaw<{ sent: number; answered: number }[]>`
        SELECT COUNT(*)::int AS sent,
               COUNT(*) FILTER (
                 WHERE r."answeredAt" IS NOT NULL
                    OR EXISTS (
                      SELECT 1 FROM "Review" v
                      WHERE v."userId" = r."userId" AND v."eventId" = r."eventId"
                    )
               )::int AS answered
        FROM "EventFeedbackRequest" r
        JOIN "Event" e ON e."id" = r."eventId"
        WHERE r."sentAt" IS NOT NULL
          AND e."testMarkedAt" IS NULL
          AND r."sentAt" >= ${from} AND r."sentAt" <= ${to}`,
      this.prisma.$queryRaw<{ average: number | null; count: number }[]>`
        SELECT ROUND(AVG(v."rating")::numeric, 1)::float8 AS average,
               COUNT(*)::int AS count
        FROM ${ALL_RATINGS} v
        JOIN "Event" e ON e."id" = v."eventId"
        WHERE e."testMarkedAt" IS NULL
          AND v."createdAt" >= ${from} AND v."createdAt" <= ${to}`,
    ]);

    const c = customers[0] ?? { buyers: 0, repeat: 0 };
    const o = organizers[0] ?? { active: 0, returning: 0 };
    const f = feedback[0] ?? { sent: 0, answered: 0 };
    const r = ratings[0] ?? { average: null, count: 0 };
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      customers: {
        buyers: Number(c.buyers),
        repeatBuyers: Number(c.repeat),
        repeatRate: rate(Number(c.repeat), Number(c.buyers)),
      },
      organizers: {
        active: Number(o.active),
        returning: Number(o.returning),
        returningRate: rate(Number(o.returning), Number(o.active)),
      },
      feedbackRequests: {
        sent: Number(f.sent),
        answered: Number(f.answered),
        answerRate: rate(Number(f.answered), Number(f.sent)),
      },
      ratings: {
        average: r.average === null ? null : Number(r.average),
        count: Number(r.count),
      },
    };
  }
}
