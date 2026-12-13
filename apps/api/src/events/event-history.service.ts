import { Injectable } from '@nestjs/common';
import { Role } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { withoutVersions } from '../audit/audit-query.service';

/** Entries returned at most. An event with more says so (`truncated`) rather than hiding it. */
export const EVENT_HISTORY_LIMIT = 1000;

/** Why an action belongs to the history card and not only to the audit log. */
const NOT_HISTORY_PREFIX = 'PLATFORM_ORGANIZER_ACCESS_';

export interface EventHistoryEntry {
  id: string;
  action: string;
  createdAt: Date;
  /** `Event`, or `EventSession` for something done to one of its dates. */
  entityType: string;
  entityId: string | null;
  actor: { email: string; fullName: string; role: string | null } | null;
  /** For a row about one date: when that date starts (now), so the line can name it. */
  session: { startsAt: Date } | null;
  metadata: unknown;
}

/**
 * An event's whole life, for the admin console: created, submitted, approved or turned down,
 * changed, paused and resumed, dates moved or cancelled, cancelled, archived or deleted, over.
 *
 * ── WHY NOT THE GENERIC AUDIT SEARCH ──────────────────────────────────────────────────
 * The event page read `Event:<id>` from the audit search, so everything done to one of its
 * DATES - a show cancelled, a date moved - was missing: those rows are written against the
 * session. This reads both, oldest first, and says who acted in what role (the organizer's
 * role in this organization, or platform staff), which the search does not.
 *
 * ── AND IT OUTLIVES THE EVENT ─────────────────────────────────────────────────────────
 * Read from the audit log alone, so an archived event - and one deleted before archiving
 * existed - still has its history; `event` is null for a row that is gone. Sessions of a
 * deleted event are gone too, so its date-level rows can no longer be tied to it.
 *
 * Admins only, holding EVENT_REVIEW and AUDIT_READ (see the controller). No new store: the
 * rows are the audit rows the actions already write.
 */
@Injectable()
export class EventHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  async history(eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        title: true,
        status: true,
        organizationId: true,
        archivedAt: true,
        archivedByUserId: true,
        archiveReason: true,
        venue: { select: { timezone: true } },
        sessions: { select: { id: true, startsAt: true } },
      },
    });
    const sessionIds = event?.sessions.map((s) => s.id) ?? [];
    const rows = await this.prisma.auditLog.findMany({
      where: {
        OR: [
          { entityType: 'Event', entityId: eventId },
          ...(sessionIds.length
            ? [{ entityType: 'EventSession', entityId: { in: sessionIds } }]
            : []),
        ],
        NOT: { action: { startsWith: NOT_HISTORY_PREFIX } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: EVENT_HISTORY_LIMIT + 1,
      include: { actor: { select: { id: true, email: true, fullName: true, roles: true } } },
    });
    const truncated = rows.length > EVENT_HISTORY_LIMIT;
    const kept = rows.slice(0, EVENT_HISTORY_LIMIT);

    // The organization: the event's, or for a deleted event the one its rows were written under.
    const organizationId =
      event?.organizationId ?? kept.find((r) => r.organizationId)?.organizationId ?? null;
    const actorIds = [
      ...new Set(kept.map((r) => r.actorUserId).filter((id): id is string => !!id)),
    ];
    const members =
      organizationId && actorIds.length
        ? await this.prisma.organizationMember.findMany({
            where: { organizationId, userId: { in: actorIds } },
            select: { userId: true, role: true },
          })
        : [];
    const memberRole = new Map(members.map((m) => [m.userId, m.role as string]));
    const sessionStart = new Map((event?.sessions ?? []).map((x) => [x.id, x.startsAt]));

    const data: EventHistoryEntry[] = kept.map((r) => ({
      id: r.id,
      action: r.action,
      createdAt: r.createdAt,
      entityType: r.entityType,
      entityId: r.entityId,
      actor: r.actor
        ? {
            email: r.actor.email,
            fullName: r.actor.fullName,
            role: roleOf(memberRole.get(r.actor.id), r.actor.roles as string[]),
          }
        : null,
      session:
        r.entityType === 'EventSession' && r.entityId && sessionStart.has(r.entityId)
          ? { startsAt: sessionStart.get(r.entityId)! }
          : null,
      metadata: withoutVersions(r.metadata),
    }));

    // What a deleted event was called, from the rows that recorded it.
    const recordedTitle = [...kept]
      .reverse()
      .map((r) => (r.metadata as { title?: unknown } | null)?.title)
      .find((t): t is string => typeof t === 'string' && t.trim() !== '');

    return {
      event: event
        ? {
            id: event.id,
            title: event.title,
            status: event.status,
            organizationId: event.organizationId,
            archivedAt: event.archivedAt,
            archivedByUserId: event.archivedByUserId,
            archiveReason: event.archiveReason,
          }
        : null,
      eventId,
      title: event?.title ?? recordedTitle ?? null,
      timeZone: event?.venue?.timezone ?? null,
      entries: data,
      truncated,
    };
  }
}

/**
 * The role the actor acted in: their role in this organization when they are a member,
 * otherwise platform staff, otherwise unknown.
 */
function roleOf(member: string | undefined, roles: string[]): string | null {
  if (member) return member;
  if (roles.includes(Role.SUPER_ADMIN)) return Role.SUPER_ADMIN;
  if (roles.includes(Role.ADMIN)) return Role.ADMIN;
  return null;
}
