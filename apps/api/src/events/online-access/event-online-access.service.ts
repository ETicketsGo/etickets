import { HttpStatus, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Role } from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { OrgAccessService } from '../../tenancy/org-access.service';
import { AuditService } from '../../audit/audit.service';
import { AppException, ErrorCodes } from '../../common/errors';
import type { RequestUser } from '../../common/decorators';

/**
 * The join link of an ONLINE or HYBRID event (EVT-07).
 *
 * ── WHO MAY READ IT ───────────────────────────────────────────────────────────────
 * Two readers, and no others:
 *   - the organizer's owners and managers, in their console (`forOrganizer`, `set`);
 *   - a valid ticket holder (`forBooking`), AFTER the caller has proved they hold the booking:
 *     the signed-in buyer's own booking, or a guest's checkout session or emailed access link.
 *     Valid means the booking is CONFIRMED, or PARTIALLY_REFUNDED with a ticket still active.
 *     A fully refunded, cancelled, expired, disputed or unpaid booking gets nothing.
 *
 * The link lives in its own table (EventOnlineAccess), never on the event row, so no public
 * event read, share text, SEO page or search index can carry it by including the event. It is
 * never put in a notification payload either: the email channel looks it up at send time
 * (EmailChannel), so it is not stored in notification rows, the in-app list, push or SMS, and
 * the log transport (which prints payloads) never sees it. Audit rows say THAT it changed, never
 * what it says.
 *
 * Reveal window: always, for a valid holder. A link shown a week early is the organizer's to
 * manage (most platforms make a new room per event); hiding it until the start time would
 * strand a buyer whose clock or time zone disagrees.
 */

/** A link somebody can follow safely: https, a real host, no user name or password in it. */
export const joinUrlSchema = z
  .string()
  .trim()
  .min(1, 'Enter the join link.')
  .max(2000, 'That link is too long.')
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        url.hostname.includes('.') &&
        url.username === '' &&
        url.password === ''
      );
    } catch {
      return false;
    }
  }, 'Use a full https:// link, like https://zoom.us/j/123.');

export const onlineAccessInputSchema = z.object({
  /** Null removes the link. */
  joinUrl: joinUrlSchema.nullable(),
  instructions: z
    .string()
    .trim()
    .max(1000, 'Keep the instructions under 1,000 characters.')
    .nullable()
    .optional()
    .transform((v) => (v ? v : null)),
});
export type OnlineAccessInput = z.infer<typeof onlineAccessInputSchema>;

export interface HolderOnlineAccess {
  joinUrl: string;
  instructions: string | null;
}

const EDITOR_ROLES = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER];
const ONLINE_MODES = new Set(['ONLINE', 'HYBRID']);

/** The holder rule, on its own so it can be proved without a database. */
export function holderMayJoin(booking: {
  status: string;
  attendanceMode: string;
  activeTickets: number;
}): boolean {
  if (!ONLINE_MODES.has(booking.attendanceMode)) return false;
  if (booking.status === 'CONFIRMED') return true;
  return booking.status === 'PARTIALLY_REFUNDED' && booking.activeTickets > 0;
}

@Injectable()
export class EventOnlineAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    private readonly audit: AuditService,
  ) {}

  /** The event, if the caller is an owner or manager of the organization that runs it. */
  private async editableEvent(user: RequestUser, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, organizationId: true, attendanceMode: true },
    });
    if (!event) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    }
    await this.access.assertMember(user, event.organizationId, EDITOR_ROLES);
    return event;
  }

  async forOrganizer(user: RequestUser, eventId: string) {
    const event = await this.editableEvent(user, eventId);
    const row = await this.prisma.eventOnlineAccess.findUnique({
      where: { eventId },
      select: { joinUrl: true, instructions: true, updatedAt: true },
    });
    return {
      attendanceMode: event.attendanceMode,
      joinUrl: row?.joinUrl ?? null,
      instructions: row?.instructions ?? null,
      updatedAt: row?.updatedAt?.toISOString() ?? null,
    };
  }

  async set(user: RequestUser, eventId: string, input: OnlineAccessInput) {
    const event = await this.editableEvent(user, eventId);
    if (input.joinUrl && !ONLINE_MODES.has(event.attendanceMode)) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Only an online or hybrid event has a join link. Change how people attend first.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const before = await this.prisma.eventOnlineAccess.findUnique({
      where: { eventId },
      select: { joinUrl: true, instructions: true },
    });

    if (!input.joinUrl) {
      if (before) await this.prisma.eventOnlineAccess.delete({ where: { eventId } });
    } else {
      const data = {
        joinUrl: input.joinUrl,
        instructions: input.instructions ?? null,
        updatedByUserId: user.id,
      };
      await this.prisma.eventOnlineAccess.upsert({
        where: { eventId },
        create: { eventId, ...data },
        update: data,
      });
    }

    const linkChanged = (before?.joinUrl ?? null) !== (input.joinUrl ?? null);
    const instructionsChanged =
      (before?.instructions ?? null) !== (input.joinUrl ? (input.instructions ?? null) : null);
    if (linkChanged || instructionsChanged) {
      // That it changed, and how. Never the link or the words: an audit row outlives the event.
      await this.audit.record({
        actorUserId: user.id,
        organizationId: event.organizationId,
        action: 'EVENT_ONLINE_ACCESS_UPDATED',
        entityType: 'Event',
        entityId: eventId,
        metadata: {
          link: !input.joinUrl ? 'REMOVED' : before ? (linkChanged ? 'CHANGED' : 'KEPT') : 'ADDED',
          instructionsChanged,
        },
      });
    }
    return this.forOrganizer(user, eventId);
  }

  /**
   * The link for the holder of `bookingId`, or null. The CALLER must already have proved the
   * reader holds this booking; this decides only whether the booking still entitles them.
   */
  async forBooking(bookingId: string): Promise<HolderOnlineAccess | null> {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        status: true,
        event: {
          select: {
            attendanceMode: true,
            onlineAccess: { select: { joinUrl: true, instructions: true } },
          },
        },
        _count: { select: { tickets: { where: { status: { in: ['ACTIVE', 'CHECKED_IN'] } } } } },
      },
    });
    const access = booking?.event?.onlineAccess;
    if (!booking || !access) return null;
    const allowed = holderMayJoin({
      status: booking.status,
      attendanceMode: booking.event.attendanceMode,
      activeTickets: booking._count.tickets,
    });
    return allowed ? { joinUrl: access.joinUrl, instructions: access.instructions } : null;
  }
}
