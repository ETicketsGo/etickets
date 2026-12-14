import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { ReviewsService } from '../reviews/reviews.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import { feedbackKey, verifyFeedbackToken, type FeedbackClaims } from './feedback-token';
import { ratingSummary, retentionFlags } from './retention-rules';

/** What the rating page shows before anything is recorded. No name, no address. */
export interface FeedbackPreview {
  event: { id: string; title: string; slug: string };
  organization: { id: string; name: string; slug: string | null };
  answered: boolean;
}

/** Comments organizers see. Never the author: no name, no email, no id. */
const ORGANIZER_COMMENT_LIMIT = 100;

/**
 * Ratings from "How was it?" links, and what organizers see of them.
 *
 * ── THE LINK ───────────────────────────────────────────────────────────────────────
 * GET (the page loading) changes nothing: mail scanners open every link in a message, and a
 * page that rated on load would let a scanner rate an event in somebody's name. The person
 * picks or confirms a score and presses Send; that POST is the only write, it goes through
 * the same eligibility rule as rating from the event page (`ReviewsService.rateAs`), and it
 * uses the link up.
 *
 * ── WHAT ORGANIZERS SEE ────────────────────────────────────────────────────────────
 * Counts, the average, the 1-5 spread, and comments with their score and date. Never who
 * wrote them. Reviews are public on the event page under the author's name, but the console
 * is where an organizer could otherwise join a comment to an order and a phone number, so the
 * console gets the words without the person.
 */
@Injectable()
export class EventFeedbackService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reviews: ReviewsService,
    private readonly access: OrgAccessService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  private claimsOrThrow(token: string): FeedbackClaims {
    const claims = verifyFeedbackToken(token, feedbackKey(this.config as ConfigService));
    if (!claims) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'This rating link is not valid or has expired. You can still rate the event from your bookings.',
        HttpStatus.BAD_REQUEST,
      );
    }
    return claims;
  }

  /** The request row the link was issued for, checked against the link's own claims. */
  private async requestFor(claims: FeedbackClaims) {
    const request = await this.prisma.eventFeedbackRequest.findUnique({
      where: { id: claims.requestId },
      select: {
        id: true,
        userId: true,
        eventId: true,
        answeredAt: true,
        sentAt: true,
        event: {
          select: {
            id: true,
            title: true,
            slug: true,
            organization: { select: { id: true, name: true, slug: true } },
          },
        },
      },
    });
    // A deleted account takes its request rows with it, so its links stop working too.
    if (
      !request ||
      !request.sentAt ||
      request.userId !== claims.userId ||
      request.eventId !== claims.eventId
    ) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'This rating link is no longer valid.',
        HttpStatus.NOT_FOUND,
      );
    }
    return request;
  }

  async preview(token: string): Promise<FeedbackPreview> {
    const request = await this.requestFor(this.claimsOrThrow(token));
    return {
      event: {
        id: request.event.id,
        title: request.event.title,
        slug: request.event.slug,
      },
      organization: {
        id: request.event.organization.id,
        name: request.event.organization.name,
        slug: request.event.organization.slug ?? null,
      },
      answered: !!request.answeredAt,
    };
  }

  /**
   * Record the rating. One use per link: the request is claimed with a conditional update
   * first, so two quick presses (or two tabs) record once and the second is told so.
   */
  async submit(
    token: string,
    input: { rating: number; comment?: string },
  ): Promise<FeedbackPreview & { rating: number }> {
    const claims = this.claimsOrThrow(token);
    const request = await this.requestFor(claims);
    const claimed = await this.prisma.eventFeedbackRequest.updateMany({
      where: { id: request.id, answeredAt: null },
      data: { answeredAt: new Date() },
    });
    if (claimed.count === 0) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Thanks, we already have your rating for this event.',
        HttpStatus.CONFLICT,
      );
    }
    try {
      const comment = input.comment?.trim();
      // On the event that was asked about, so the organizer's view and "answered" agree.
      await this.reviews.rateAs(
        claims.userId,
        {
          eventId: claims.eventId,
          rating: input.rating,
          ...(comment ? { comment } : {}),
        },
        { onThisListing: true },
      );
    } catch (err) {
      // Not recorded (no longer eligible, say a refund since): give the link back.
      await this.prisma.eventFeedbackRequest.update({
        where: { id: request.id },
        data: { answeredAt: null },
      });
      throw err;
    }
    const preview = await this.preview(token);
    return { ...preview, answered: true, rating: input.rating };
  }

  /** One event's ratings for its organizer. `enabled: false` (and nothing else) when off. */
  async forOrganizer(user: RequestUser, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, organizationId: true },
    });
    if (!event) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    }
    await this.access.assertMember(user, event.organizationId, [
      Role.ORGANIZER_OWNER,
      Role.ORGANIZER_MANAGER,
    ]);
    if (!retentionFlags(this.config).organizerFeedbackView) return { enabled: false as const };

    const [ratings, comments, requests] = await Promise.all([
      this.prisma.review.findMany({ where: { eventId }, select: { rating: true } }),
      this.prisma.review.findMany({
        where: { eventId, comment: { not: null } },
        orderBy: { createdAt: 'desc' },
        take: ORGANIZER_COMMENT_LIMIT,
        // No user, no userId, no id: the console does not join a comment to an order. Not anonymity:
        // the review is public on the event page under the author's name.
        select: { rating: true, comment: true, createdAt: true },
      }),
      this.prisma.eventFeedbackRequest.count({ where: { eventId, sentAt: { not: null } } }),
    ]);
    return {
      enabled: true as const,
      eventId,
      ...ratingSummary(ratings.map((r) => r.rating)),
      requestsSent: requests,
      comments: comments
        .filter((c) => (c.comment ?? '').trim() !== '')
        .map((c) => ({ rating: c.rating, comment: c.comment as string, createdAt: c.createdAt })),
    };
  }

  /** Average and count per event, for the events list. Only this organization's events. */
  async summaryForOrganization(user: RequestUser, organizationId: string) {
    await this.access.assertMember(user, organizationId, [
      Role.ORGANIZER_OWNER,
      Role.ORGANIZER_MANAGER,
    ]);
    if (!retentionFlags(this.config).organizerFeedbackView) {
      return { enabled: false as const, events: [] };
    }
    const rows = await this.prisma.$queryRaw<{ eventId: string; average: number; count: number }[]>`
      SELECT r."eventId" AS "eventId",
             ROUND(AVG(r."rating")::numeric, 1)::float8 AS "average",
             COUNT(*)::int AS "count"
      FROM "Review" r
      JOIN "Event" e ON e."id" = r."eventId"
      WHERE e."organizationId" = ${organizationId}
      GROUP BY r."eventId"
    `;
    return {
      enabled: true as const,
      events: rows.map((r) => ({
        eventId: r.eventId,
        average: Number(r.average),
        count: Number(r.count),
      })),
    };
  }
}
