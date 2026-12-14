import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FeedbackKind, Role } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import { retentionFlags } from './retention-rules';
import {
  ACCOUNT_DELETION_REASONS,
  EVENT_CHANGE_ACTIONS,
  EVENT_CHANGE_REASONS,
  type EventChangeAction,
  normaliseReason,
  scrubComment,
} from './exit-feedback';

/**
 * "Why?" when an organizer cancels, deletes or pauses an event, and the switch the web apps ask
 * about before offering any of the exit questions (this, and the account deletion page).
 *
 * Asked AFTER the action succeeded, from the same dialog, so it can never get in the way of
 * cancelling: the cancellation (and its refunds) is untouched, and a failed or skipped answer
 * changes nothing. Stored as a Feedback row of kind EVENT_CHANGE, status CLOSED (a signal for
 * the team, not a support request), with the organizer, the event id and the action. Behind
 * EXIT_FEEDBACK_ENABLED: off, nothing is offered and nothing is written.
 */
@Injectable()
export class ExitFeedbackService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  private get enabled(): boolean {
    return retentionFlags(this.config).exitFeedback;
  }

  /** Whether to show the optional questions, and the codes they offer. */
  options() {
    return {
      enabled: this.enabled,
      accountDeletionReasons: [...ACCOUNT_DELETION_REASONS],
      eventChangeReasons: [...EVENT_CHANGE_REASONS],
      eventChangeActions: [...EVENT_CHANGE_ACTIONS],
    };
  }

  /**
   * Record why an event was cancelled, deleted or paused. Owners and managers of the
   * organization only. The event may be gone already (a deleted draft), so it is checked only
   * when it still exists: then it must be this organization's, and its title is taken from the
   * database, never from the request.
   */
  async recordEventChange(
    user: RequestUser,
    organizationId: string,
    input: { eventId: string; action: EventChangeAction; reason?: string; comment?: string },
  ): Promise<{ recorded: boolean }> {
    await this.access.assertMember(user, organizationId, [
      Role.ORGANIZER_OWNER,
      Role.ORGANIZER_MANAGER,
    ]);
    if (!this.enabled) return { recorded: false };
    const reason = normaliseReason(EVENT_CHANGE_REASONS, input.reason);
    const comment = scrubComment(input.comment);
    if (!reason && !comment) return { recorded: false };

    const event = await this.prisma.event.findUnique({
      where: { id: input.eventId },
      select: { id: true, organizationId: true, title: true },
    });
    if (event && event.organizationId !== organizationId) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    }
    await this.prisma.feedback.create({
      data: {
        kind: FeedbackKind.EVENT_CHANGE,
        userId: user.id,
        organizationId,
        subject: `${input.action}:${reason ?? 'OTHER'}`,
        message: comment ?? '',
        status: 'CLOSED',
        metadata: {
          action: input.action,
          reason: reason ?? 'OTHER',
          eventId: input.eventId,
          eventTitle: event?.title ?? null,
        },
      },
    });
    return { recorded: true };
  }
}
