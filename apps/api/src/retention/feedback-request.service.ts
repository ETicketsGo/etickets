import { randomUUID } from 'node:crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationType } from '@eticketsgo/shared-types';
import { DEFAULT_LOCALE, isLocale } from '@eticketsgo/i18n';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { CommunicationConsentService } from '../engagement/communication-consent.service';
import { ConsentPurpose } from '../engagement/consent-purpose';
import { signUnsubscribeToken, unsubscribeKey } from '../engagement/unsubscribe-token';
import { redirectUrl } from '../common/console-urls';
import { feedbackKey, signFeedbackToken } from './feedback-token';
import {
  feedbackSkipReason,
  feedbackTiming,
  feedbackWindow,
  retentionFlags,
  type FeedbackSkipReason,
} from './retention-rules';

export interface FeedbackSweepSummary {
  considered: number;
  sent: number;
  skipped: number;
  failed: number;
}

interface Candidate {
  userId: string;
  eventId: string;
}

/**
 * "How was it?" - one email per person and event, a few hours after the event's last show.
 *
 * ── WHO IS ASKED ───────────────────────────────────────────────────────────────────
 * An ACTIVE account holding a live booking (CONFIRMED or PARTIALLY_REFUNDED) for an event that
 * is COMPLETED (its last session has ended, so not cancelled or archived) and is not a test
 * event, whose last non-cancelled session ended between `FEEDBACK_REQUEST_MAX_AGE_HOURS` and
 * `FEEDBACK_REQUEST_DELAY_HOURS` ago. Guests (no account) are not asked in phase 1.
 *
 * Then, per person: not if they said no to feedback emails, not if they unsubscribed from all
 * ETicketsGo email, not if they already rated it (see `feedbackSkipReason`).
 *
 * ── WHY IT CANNOT SEND TWICE ───────────────────────────────────────────────────────
 * The `EventFeedbackRequest` row (unique per person and event) and the queued notification are
 * written in ONE transaction, and the row is inserted with ON CONFLICT DO NOTHING. Two workers,
 * a retried job or a restart all agree in the database on exactly one row and one email. A
 * skipped person gets a row too, so the batch never stalls on the same people every tick.
 */
@Injectable()
export class FeedbackRequestService {
  private readonly logger = new Logger('FeedbackRequests');

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly consent: CommunicationConsentService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** The people due a request right now, oldest event ending first. Read only. */
  async dueCandidates(now: Date, limit: number): Promise<Candidate[]> {
    const { from, to } = feedbackWindow(now, feedbackTiming(this.config));
    return this.prisma.$queryRaw<Candidate[]>`
      WITH due AS (
        SELECT e."id" AS "eventId", MAX(s."endsAt") AS "lastEnd"
        FROM "Event" e
        JOIN "EventSession" s ON s."eventId" = e."id" AND s."status" <> 'CANCELLED'
        WHERE e."status" = 'COMPLETED'
          AND e."testMarkedAt" IS NULL
        GROUP BY e."id"
        HAVING MAX(s."endsAt") >= ${from} AND MAX(s."endsAt") <= ${to}
      )
      SELECT DISTINCT b."userId" AS "userId", b."eventId" AS "eventId", d."lastEnd"
      FROM due d
      JOIN "Booking" b ON b."eventId" = d."eventId"
      JOIN "User" u ON u."id" = b."userId"
      WHERE b."userId" IS NOT NULL
        AND b."status" IN ('CONFIRMED', 'PARTIALLY_REFUNDED')
        AND u."status" = 'ACTIVE'
        AND NOT EXISTS (
          SELECT 1 FROM "EventFeedbackRequest" r
          WHERE r."userId" = b."userId" AND r."eventId" = b."eventId"
        )
      ORDER BY d."lastEnd" ASC, b."eventId" ASC, b."userId" ASC
      LIMIT ${limit}
    `;
  }

  /** One sweep. Does nothing at all unless FEEDBACK_REQUESTS_ENABLED is "true". */
  async runDue(
    now: Date = new Date(),
    opts: { batchSize?: number } = {},
  ): Promise<FeedbackSweepSummary> {
    const summary: FeedbackSweepSummary = { considered: 0, sent: 0, skipped: 0, failed: 0 };
    if (!retentionFlags(this.config).feedbackRequests) return summary;

    const candidates = await this.dueCandidates(now, opts.batchSize ?? 200);
    for (const candidate of candidates) {
      summary.considered += 1;
      try {
        const outcome = await this.handle(candidate, now);
        if (outcome === 'sent') summary.sent += 1;
        else if (outcome === 'skipped') summary.skipped += 1;
      } catch (err) {
        // One person's failure never stops the rest; with no row written they are retried.
        summary.failed += 1;
        this.logger.warn(
          `feedback request for event ${candidate.eventId} failed, continuing - ${
            err instanceof Error ? err.name : 'Error'
          }`,
        );
      }
    }
    if (summary.sent > 0 || summary.failed > 0) {
      this.logger.log(
        `feedback requests: ${summary.sent} sent, ${summary.skipped} skipped, ${summary.failed} failed`,
      );
    }
    return summary;
  }

  private async handle(candidate: Candidate, now: Date): Promise<'sent' | 'skipped' | 'duplicate'> {
    const [user, event] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: candidate.userId },
        select: { id: true, email: true, locale: true },
      }),
      this.prisma.event.findUnique({
        where: { id: candidate.eventId },
        select: {
          id: true,
          title: true,
          movieId: true,
          organization: { select: { name: true } },
        },
      }),
    ]);
    if (!user || !event) return 'duplicate';

    const email = user.email?.trim() ?? '';
    const subject = { userId: user.id, email };
    const [preference, unsubscribedFromAll, reviewed] = email
      ? await Promise.all([
          this.consent.feedbackRequests(subject),
          this.consent.globalMarketingUnsubscribed(email),
          this.alreadyReviewed(user.id, event.id, event.movieId),
        ])
      : [{ granted: false }, false, false];

    const reason = feedbackSkipReason({
      hasEmail: email.includes('@'),
      feedbackRequestsAllowed: preference.granted,
      unsubscribedFromAll,
      alreadyReviewed: reviewed,
    });
    if (reason) {
      const wrote = await this.recordSkip(candidate, reason);
      return wrote ? 'skipped' : 'duplicate';
    }

    const requestId = randomUUID();
    const locale = isLocale(user.locale ?? '') ? (user.locale as string) : DEFAULT_LOCALE;
    const payload = this.payloadFor({
      requestId,
      userId: user.id,
      email,
      eventId: event.id,
      eventTitle: event.title,
      organizationName: event.organization?.name ?? '',
      locale,
      now,
    });

    return this.prisma.$transaction(async (tx) => {
      const created = await tx.eventFeedbackRequest.createMany({
        data: [{ id: requestId, userId: user.id, eventId: event.id, sentAt: now }],
        skipDuplicates: true,
      });
      if (created.count === 0) return 'duplicate' as const;
      await this.notifications.send(
        {
          type: NotificationType.FEEDBACK_REQUEST,
          userId: user.id,
          toEmail: email,
          channels: ['email'],
          payload,
          intentKey: `feedback-request:${user.id}:${event.id}`,
        },
        tx,
      );
      return 'sent' as const;
    });
  }

  private async recordSkip(candidate: Candidate, reason: FeedbackSkipReason): Promise<boolean> {
    const created = await this.prisma.eventFeedbackRequest.createMany({
      data: [{ userId: candidate.userId, eventId: candidate.eventId, skippedReason: reason }],
      skipDuplicates: true,
    });
    return created.count > 0;
  }

  /** Rated this event, or - for a cinema listing - the same film through any listing. */
  private async alreadyReviewed(
    userId: string,
    eventId: string,
    movieId: string | null,
  ): Promise<boolean> {
    const found = await this.prisma.review.findFirst({
      where: movieId ? { userId, event: { movieId } } : { userId, eventId },
      select: { id: true },
    });
    return !!found;
  }

  /**
   * What the email carries: five rating links (one per score), the plain page link, and a
   * signed link that stops only these emails. Every link is on this deployment's own storefront.
   */
  payloadFor(input: {
    requestId: string;
    userId: string;
    email: string;
    eventId: string;
    eventTitle: string;
    organizationName: string;
    locale: string;
    now: Date;
  }): Record<string, unknown> {
    const config = this.config as ConfigService;
    const token = signFeedbackToken(
      {
        requestId: input.requestId,
        userId: input.userId,
        eventId: input.eventId,
        issuedAt: Math.floor(input.now.getTime() / 1000),
      },
      feedbackKey(config),
    );
    const prefix = input.locale === DEFAULT_LOCALE ? '' : `/${input.locale}`;
    const page = redirectUrl(config, {
      site: 'customer',
      path: `${prefix}/feedback/${token}`,
      purpose: 'feedback page',
    });
    const unsubscribeToken = signUnsubscribeToken(
      {
        userId: input.userId,
        email: input.email,
        scope: 'global',
        organizationId: null,
        purpose: ConsentPurpose.FEEDBACK_REQUESTS,
      },
      unsubscribeKey(config),
    );
    const unsubscribeUrl = redirectUrl(config, {
      site: 'customer',
      path: `${prefix}/unsubscribe/${unsubscribeToken}`,
      purpose: 'feedback unsubscribe page',
    });
    return {
      eventId: input.eventId,
      eventTitle: input.eventTitle,
      organizationName: input.organizationName,
      ratingUrls: [1, 2, 3, 4, 5].map((n) => `${page}?rating=${n}`),
      unsubscribeUrl,
    };
  }
}
