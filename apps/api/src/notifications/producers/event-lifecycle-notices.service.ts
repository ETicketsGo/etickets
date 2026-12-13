import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationType, Role } from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminAudienceService } from '../admin-audience.service';
import { adminConsoleLink } from '../../common/console-urls';
import { SHOW_ZONE_SCREEN_SELECT, showTimezone } from '../../spaces/space-owner';
import { reviewerHasSeen } from '../../events/event-lifecycle';

/**
 * What an organizer did to an event that the platform team is told about.
 *
 * Submitting, and changing an approved event, are NOT here: both already reach the reviewers
 * as EVENT_SUBMITTED (a change to an approved event can only go live through pause, edit,
 * resume, which sends it to review as RESUME_WITH_CHANGES). Telling them twice would teach
 * them to skim the inbox.
 */
export type LifecycleAction =
  'CANCELLED' | 'SHOW_CANCELLED' | 'RESCHEDULED' | 'ARCHIVED' | 'PAUSED';

export interface LifecycleNoticeInput {
  action: LifecycleAction;
  eventId: string;
  actorUserId: string;
  /**
   * The event's status before the action, and after it. Left out for a show cancel or a
   * reschedule, which change a date and not the event: both are then the event's status now.
   */
  previousStatus?: string;
  newStatus?: string;
  reason?: string | null;
  /** When it happened. Defaults to now. */
  occurredAt?: Date;
  /** The one date a show cancellation or a reschedule is about. */
  session?: { id: string; startsAt: Date; previousStartsAt?: Date | null };
  /**
   * The part of the intent key that makes a repeat the SAME notice: nothing for a whole-event
   * cancel or archive (one per event), the session for a show cancel, the session and the new
   * time for a reschedule, the moment of the pause for a pause.
   */
  discriminator?: string;
  /** Extra facts for the payload (dates cancelled, bookings owed a refund). */
  extra?: Record<string, unknown>;
}

/** Dates listed in the payload. A cinema run has hundreds; the notice names the first few. */
const SCHEDULE_LIMIT = 5;

/** The intent key one notice is deduplicated on, per admin. Exported for the specs. */
export function lifecycleIntentKey(
  input: Pick<LifecycleNoticeInput, 'eventId' | 'action' | 'discriminator'>,
): string {
  return `event-lifecycle:${input.eventId}:${input.action}:${input.discriminator ?? 'event'}`;
}

/**
 * Telling the platform team when an organizer cancels, archives, pauses or reschedules an
 * event they have seen.
 *
 * ── WHY ────────────────────────────────────────────────────────────────────────────
 * On PROD an organizer hard-deleted an approved, published event the day after it was approved,
 * and nobody was told (2026-12-13). Cancelling an event, pulling it off sale or moving a date
 * all change what buyers were promised, and until now only the organizer and the audit log knew.
 *
 * ── WHO, AND WHEN NOT ──────────────────────────────────────────────────────────────
 * Every active admin, through `notifyAdmins` (in-app and email, per each admin's preferences),
 * as EVENT_SUBMITTED is. Not sent:
 *  - for a draft no reviewer has seen (see `reviewerHasSeen`): nothing to tell them about;
 *  - when platform staff did it themselves: the admin console already shows it to them, and the
 *    history card records it;
 *  - for a show cancelled because the whole event was: the event's own notice says so once,
 *    instead of one notice per date.
 *
 * ── ONCE ───────────────────────────────────────────────────────────────────────────
 * Each notice carries an intent key (`lifecycleIntentKey`), so a retried request, or a second
 * worker reaching the same action, sends nothing new.
 *
 * Never throws: the organizer's action is done and durable by the time this runs.
 */
@Injectable()
export class EventLifecycleNoticeService {
  private readonly logger = new Logger(EventLifecycleNoticeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audience: AdminAudienceService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** Send the notice, or decide not to. Returns how many admins were notified. */
  async notify(input: LifecycleNoticeInput): Promise<number> {
    try {
      return await this.send(input);
    } catch (err) {
      this.logger.error(
        `${input.action} notice for event ${input.eventId} not sent: ${(err as Error)?.message}`,
      );
      return 0;
    }
  }

  private async send(input: LifecycleNoticeInput): Promise<number> {
    const event = await this.prisma.event.findUnique({
      where: { id: input.eventId },
      select: {
        id: true,
        title: true,
        status: true,
        publishedAt: true,
        organizationId: true,
        organization: { select: { name: true } },
        venue: { select: { name: true, city: true, timezone: true, country: true } },
        sessions: {
          where: { status: { not: 'CANCELLED' } },
          orderBy: { startsAt: 'asc' },
          select: {
            id: true,
            startsAt: true,
            endsAt: true,
            screen: { select: SHOW_ZONE_SCREEN_SELECT },
          },
        },
      },
    });
    if (!event) return 0;

    if (!(await reviewerHasSeen(this.prisma, event, input.previousStatus))) return 0;
    // A date cancelled as part of cancelling the whole event: that notice covers it.
    if (input.action === 'SHOW_CANCELLED' && event.status === 'CANCELLED') return 0;

    const actor = await this.actorOf(input.actorUserId, event.organizationId);
    if (!actor) return 0;

    const timeZone =
      showTimezone(event.sessions[0]?.screen, event.venue) ?? event.venue?.timezone ?? 'UTC';
    const schedule = event.sessions.slice(0, SCHEDULE_LIMIT).map((s) => ({
      startsAt: s.startsAt.toISOString(),
      endsAt: s.endsAt.toISOString(),
    }));
    const link = this.config
      ? adminConsoleLink(this.config, `/admin/events/${encodeURIComponent(event.id)}`)
      : null;
    const organizationLink = this.config
      ? adminConsoleLink(
          this.config,
          `/admin/organizers/${encodeURIComponent(event.organizationId)}`,
        )
      : null;

    const payload: Record<string, unknown> = {
      action: input.action,
      eventId: event.id,
      eventTitle: event.title,
      organizationId: event.organizationId,
      organizationName: event.organization?.name ?? '',
      venueName: event.venue?.name ?? '',
      previousStatus: input.previousStatus ?? event.status,
      newStatus: input.newStatus ?? event.status,
      actorUserId: input.actorUserId,
      actorName: actor.name,
      actorRole: actor.role,
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      occurredAt: (input.occurredAt ?? new Date()).toISOString(),
      timeZone,
      schedule,
      sessionCount: event.sessions.length,
      ...(input.session
        ? {
            sessionId: input.session.id,
            startsAt: input.session.startsAt.toISOString(),
            ...(input.session.previousStartsAt
              ? { previousStartsAt: input.session.previousStartsAt.toISOString() }
              : {}),
          }
        : {}),
      ...(input.extra ?? {}),
      ...(link ? { link } : {}),
      ...(organizationLink ? { organizationLink } : {}),
    };
    return this.audience.notifyAdmins(NotificationType.EVENT_LIFECYCLE_CHANGED, payload, {
      intentKey: lifecycleIntentKey(input),
    });
  }

  /**
   * Who acted, by name and by the role they acted in. Null for platform staff acting from the
   * admin console (no membership in the organization): they are not told about themselves.
   */
  private async actorOf(
    userId: string,
    organizationId: string,
  ): Promise<{ name: string; role: string } | null> {
    const [user, member] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { fullName: true, email: true },
      }),
      this.prisma.organizationMember.findFirst({
        where: { userId, organizationId },
        select: { role: true },
      }),
    ]);
    if (!member) return null;
    return {
      name: user?.fullName?.trim() || user?.email || 'Unknown user',
      role: member.role || Role.ORGANIZER_MANAGER,
    };
  }
}
