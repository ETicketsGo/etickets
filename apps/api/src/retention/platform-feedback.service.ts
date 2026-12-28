import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventStatus } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import type { RequestUser } from '../common/decorators';
import {
  PLATFORM_FEEDBACK_INTERVAL_DAYS,
  netPromoterScore,
  retentionFlags,
  shouldAskPlatformFeedback,
} from './retention-rules';

/**
 * "How is ETicketsGo working for you?" - organizers telling the platform, 0-10 and a comment.
 *
 * Asked in the console only after one of the organization's events has finished, and at most
 * once every 90 days per person, counting a dismissal as an ask. Behind
 * ORGANIZER_PLATFORM_FEEDBACK_ENABLED: off, the card is never offered and nothing is written.
 */
@Injectable()
export class PlatformFeedbackService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  private get enabled(): boolean {
    return retentionFlags(this.config).organizerPlatformFeedback;
  }

  private async lastAskedAt(userId: string): Promise<Date | null> {
    const last = await this.prisma.organizerPlatformFeedback.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    return last?.createdAt ?? null;
  }

  /** Whether to show the card to this team member, in this organization, now. */
  async prompt(user: RequestUser, organizationId: string, now = new Date()) {
    await this.access.assertMember(user, organizationId);
    if (!this.enabled) return { enabled: false, show: false };
    const [completed, lastAskedAt] = await Promise.all([
      this.prisma.event.count({
        where: { organizationId, status: EventStatus.COMPLETED, testMarkedAt: null },
      }),
      this.lastAskedAt(user.id),
    ]);
    return {
      enabled: true,
      show: shouldAskPlatformFeedback({ now, hasCompletedEvent: completed > 0, lastAskedAt }),
    };
  }

  /**
   * An answer or a dismissal. Refused quietly (recorded: false) when the person was asked
   * within the last 90 days, so a double submit or a stale tab never writes twice.
   *
   * The check and the insert run in one transaction holding a per-person advisory lock, so two
   * concurrent submits (two tabs, a double click on a slow link) are serialised: the second
   * waits, then sees the first row and records nothing. Without the lock both could read "not
   * asked yet" and both insert.
   */
  async submit(
    user: RequestUser,
    organizationId: string,
    input: { score?: number | null; comment?: string | null; dismissed?: boolean },
    now = new Date(),
  ) {
    await this.access.assertMember(user, organizationId);
    if (!this.enabled) return { recorded: false };
    const dismissed = input.dismissed === true || input.score === null || input.score === undefined;
    const comment = input.comment?.trim();
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`platform-feedback:${user.id}`}))`;
      const last = await tx.organizerPlatformFeedback.findFirst({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      const lastAskedAt = last?.createdAt ?? null;
      if (!shouldAskPlatformFeedback({ now, hasCompletedEvent: true, lastAskedAt })) {
        return { recorded: false };
      }
      await tx.organizerPlatformFeedback.create({
        data: {
          userId: user.id,
          organizationId,
          score: dismissed ? null : input.score,
          comment: !dismissed && comment ? comment : null,
          dismissed,
        },
      });
      return { recorded: true };
    });
  }

  /**
   * For the admin console: every answer (newest first) with the organization's name, and the
   * average and NPS over the answers in the range. Dismissals are counted, not listed.
   */
  async adminList(range: { from: Date; to: Date }, limit = 200) {
    const where = { createdAt: { gte: range.from, lte: range.to } };
    const answeredWhere = { ...where, dismissed: false, score: { not: null } };
    const [all, answers, dismissed] = await Promise.all([
      // Every score in the range, for the figures; the list below is capped.
      this.prisma.organizerPlatformFeedback.findMany({
        where: answeredWhere,
        select: { score: true },
      }),
      this.prisma.organizerPlatformFeedback.findMany({
        where: answeredWhere,
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          id: true,
          score: true,
          comment: true,
          createdAt: true,
          organization: { select: { id: true, name: true } },
        },
      }),
      this.prisma.organizerPlatformFeedback.count({ where: { ...where, dismissed: true } }),
    ]);
    const scores = all.map((a) => a.score as number);
    return {
      intervalDays: PLATFORM_FEEDBACK_INTERVAL_DAYS,
      answered: scores.length,
      dismissed,
      average: scores.length
        ? Math.round((scores.reduce((s, n) => s + n, 0) / scores.length) * 10) / 10
        : null,
      nps: netPromoterScore(scores),
      items: answers.map((a) => ({
        id: a.id,
        score: a.score as number,
        comment: a.comment,
        createdAt: a.createdAt,
        organization: a.organization,
      })),
    };
  }
}
