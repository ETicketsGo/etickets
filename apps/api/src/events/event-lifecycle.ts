import { EventStatus } from '@eticketsgo/shared-types';
import type { Prisma } from '@prisma/client';

/**
 * Has anybody outside the organizer seen this event? The one question behind two rules:
 *
 *  - DELETE OR ARCHIVE. An organizer's "delete" of an event a reviewer has seen archives it
 *    instead of removing the row. On PROD an organizer hard-deleted an approved, published
 *    event the day after it was approved (2026-12-13): nobody was told, the admin console
 *    404'd on it and only one audit row was left. A draft nobody else has seen is still
 *    deleted outright - there is nothing to keep.
 *  - TELL THE PLATFORM TEAM OR NOT. A lifecycle notice to admins (cancelled, archived,
 *    paused, rescheduled) is about an event they reviewed. A draft never submitted pages
 *    nobody.
 *
 * "Seen" is decided from the record, never from the request:
 *  - a status only a submitted event reaches (anything but DRAFT and CANCELLED - a draft can
 *    be cancelled without ever being sent for review), or
 *  - a publish date, or
 *  - any Event audit row a draft does not write on its own (see DRAFT_ONLY_ACTIONS): a
 *    submission, a decision, a pause. An action not on that list counts as
 *    seen, so a new kind of audit row errs toward keeping the record.
 */

/**
 * Audit actions a draft writes while its organizer builds it, before anybody reviews it.
 * Everything else on an Event's trail means the event went further than a draft.
 */
export const DRAFT_ONLY_ACTIONS: readonly string[] = [
  'EVENT_CREATED',
  'EVENT_DUPLICATED',
  'EVENT_IMAGE_ADDED',
  'EVENT_IMAGE_REMOVED',
  'EVENT_IMAGES_REORDERED',
  'EVENT_IMAGE_FOCAL_POINT_SET',
  'EVENT_SALES_WINDOW_CHANGED',
  'EVENT_SEAT_AVAILABILITY_CHANGED',
  /*
    Says nothing about review on its own: a draft can be cancelled without ever being sent. An
    event that was reviewed and then cancelled is caught by its other rows and its publish date.
  */
  'EVENT_CANCELLED',
];

/** Statuses an event can only be in once it has been submitted. */
const SUBMITTED_STATUSES: readonly string[] = [
  EventStatus.UNDER_REVIEW,
  EventStatus.PUBLISHED,
  EventStatus.PAUSED,
  EventStatus.SOLD_OUT,
  EventStatus.COMPLETED,
  EventStatus.ARCHIVED,
];

export interface SeenInput {
  id: string;
  status: string;
  publishedAt?: Date | null;
}

/** True when the status or publish date alone already says a reviewer has seen it. */
export function seenFromRecord(event: SeenInput, previousStatus?: string | null): boolean {
  return (
    SUBMITTED_STATUSES.includes(event.status) ||
    (!!previousStatus && SUBMITTED_STATUSES.includes(previousStatus)) ||
    !!event.publishedAt
  );
}

/** Whether a reviewer has seen this event. One indexed count at most. */
export async function reviewerHasSeen(
  db: Pick<Prisma.TransactionClient, 'auditLog'>,
  event: SeenInput,
  previousStatus?: string | null,
): Promise<boolean> {
  if (seenFromRecord(event, previousStatus)) return true;
  const beyondDraft = await db.auditLog.count({
    where: {
      entityType: 'Event',
      entityId: event.id,
      action: { notIn: [...DRAFT_ONLY_ACTIONS] },
    },
  });
  return beyondDraft > 0;
}

/**
 * Per event: whether "delete" removes it (a draft nobody has seen) or archives it. One query for
 * a whole list, so the organizer's event list can label the button before it is pressed.
 */
export async function removalModes(
  db: Pick<Prisma.TransactionClient, 'auditLog'>,
  events: SeenInput[],
): Promise<Map<string, 'DELETE' | 'ARCHIVE'>> {
  const modes = new Map<string, 'DELETE' | 'ARCHIVE'>();
  const unsure = events.filter((e) => !seenFromRecord(e)).map((e) => e.id);
  const seen = new Set<string>();
  if (unsure.length > 0) {
    const rows = await db.auditLog.findMany({
      where: {
        entityType: 'Event',
        entityId: { in: unsure },
        action: { notIn: [...DRAFT_ONLY_ACTIONS] },
      },
      select: { entityId: true },
      distinct: ['entityId'],
    });
    for (const r of rows) if (r.entityId) seen.add(r.entityId);
  }
  for (const e of events) {
    modes.set(e.id, seenFromRecord(e) || seen.has(e.id) ? 'ARCHIVE' : 'DELETE');
  }
  return modes;
}
