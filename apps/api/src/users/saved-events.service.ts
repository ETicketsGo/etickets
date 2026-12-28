import { HttpStatus, Injectable } from '@nestjs/common';
import { EventStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';

/** The most events one person may keep saved. A shortlist, not a bulk export. */
export const SAVED_EVENTS_MAX = 200;

/** Events nobody outside the organizer's team can see; they cannot be saved. */
const NOT_PUBLIC: EventStatus[] = [
  EventStatus.DRAFT,
  EventStatus.UNDER_REVIEW,
  EventStatus.ARCHIVED,
];

export interface SavedEventView {
  eventId: string;
  savedAt: string;
}

/**
 * The events a signed-in person saved (the heart), kept on their account so they follow them
 * from the website to the app.
 *
 * Ids only. The pages and the app read the current event details from the public catalogue
 * (`GET /public/events?ids=`), which already drops anything no longer on sale, so a saved list
 * never shows a stale price or a cancelled show.
 *
 * Every method acts on the caller's own list; no route takes a user id. Save is idempotent
 * (the (userId, eventId) unique index plus skip-duplicates), remove is a delete of whatever is
 * there, and the cap is checked under a lock on the user's row so two tabs cannot both slip
 * past it.
 */
@Injectable()
export class SavedEventsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(user: RequestUser): Promise<{ data: SavedEventView[]; max: number }> {
    const rows = await this.prisma.savedEvent.findMany({
      where: { userId: user.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: SAVED_EVENTS_MAX,
      select: { eventId: true, createdAt: true },
    });
    return {
      data: rows.map((r) => ({ eventId: r.eventId, savedAt: r.createdAt.toISOString() })),
      max: SAVED_EVENTS_MAX,
    };
  }

  /** Save one event. Saving it again changes nothing and is not an error. */
  async save(user: RequestUser, eventId: string): Promise<SavedEventView> {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, status: true },
    });
    // Unknown and not-public look the same, so ids cannot be probed for unpublished events.
    if (!event || NOT_PUBLIC.includes(event.status)) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    }

    return this.prisma.$transaction(async (tx) => {
      // Serialises this person's saves, so the count below cannot be stale.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;
      const existing = await tx.savedEvent.findUnique({
        where: { userId_eventId: { userId: user.id, eventId } },
        select: { eventId: true, createdAt: true },
      });
      if (existing) {
        return { eventId: existing.eventId, savedAt: existing.createdAt.toISOString() };
      }
      const count = await tx.savedEvent.count({ where: { userId: user.id } });
      if (count >= SAVED_EVENTS_MAX) {
        throw new AppException(
          ErrorCodes.VALIDATION_FAILED,
          `You can save up to ${SAVED_EVENTS_MAX} events. Remove one to save another.`,
          HttpStatus.UNPROCESSABLE_ENTITY,
          { max: SAVED_EVENTS_MAX },
        );
      }
      const created = await tx.savedEvent.create({
        data: { userId: user.id, eventId },
        select: { eventId: true, createdAt: true },
      });
      return { eventId: created.eventId, savedAt: created.createdAt.toISOString() };
    });
  }

  /** Remove one event. Removing one that is not saved changes nothing. */
  async remove(user: RequestUser, eventId: string): Promise<void> {
    await this.prisma.savedEvent.deleteMany({ where: { userId: user.id, eventId } });
  }
}
