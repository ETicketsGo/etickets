import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Role } from '@eticketsgo/shared-types';
import type { EventSeatAvailabilityInput } from '@eticketsgo/validation';
import { PrismaService } from '../prisma/prisma.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { AppException, ErrorCodes } from '../common/errors';
import { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../common/decorators';

/**
 * Which seats are on sale for ONE event, without changing the venue's layout.
 *
 * -- WHY ---------------------------------------------------------------------------------
 * A layout is the room; an event decides what of the room it sells. A four-sided arena sells
 * its corners for a basketball game and not for a concert whose stage blocks them; a concert
 * hides the seats behind its stage; a theatre opens its restricted-view seats only when the
 * rest have gone. Editing the layout for that would change every other event in the room, so
 * it is done here, per date, on the show's own seats.
 *
 * -- BUILT ON THE SEAT OVERRIDES, NOT BESIDE THEM -----------------------------------------
 * Closing a seat is the same per-show block every operator override already is (`ShowSeat`
 * BLOCKED, kind CLOSED or HIDDEN), so booking needs no change: a hold is
 * `UPDATE ... WHERE status = 'AVAILABLE'`, and a closed seat is not available. One conditional
 * statement per date changes the seats, and its WHERE clause is the guard:
 * - a seat that is SOLD, or in a checkout that has not expired, is never touched - an
 *   existing booking always keeps its seat;
 * - another block (house, maintenance, VIP, emergency) is never overwritten, and "open"
 *   releases only what this feature closed or hid;
 * - aisles and gaps have no show seat to change.
 */

const ORGANIZER_ROLES = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER];

/** Kinds this feature sets and clears. Every other override belongs to somebody else. */
const OWN_KINDS = ['CLOSED', 'HIDDEN'] as const;

export interface SeatCounts {
  /** Seats in the room for this date (gaps and aisles are not seats). */
  physical: number;
  /** Can be bought right now. */
  onSale: number;
  sold: number;
  /** In somebody's checkout that has not expired. */
  held: number;
  closed: number;
  hidden: number;
  /** Held back by the house (the layout's house seats, or a house block). */
  house: number;
  /** Any other operator block: maintenance, VIP, emergency, companion, manual. */
  otherBlocked: number;
  restrictedView: number;
  restrictedViewOnSale: number;
  /** Wheelchair spaces and their companion seats. */
  accessible: number;
}

export interface EventSeatAvailability {
  eventId: string;
  sessionId: string;
  totals: SeatCounts;
  sections: (SeatCounts & {
    name: string;
    tier: string | null;
    rows: (SeatCounts & { label: string })[];
  })[];
}

export interface EventSeatAvailabilityResult {
  action: EventSeatAvailabilityInput['action'];
  sessions: {
    sessionId: string;
    /** Seats the request named on this date. */
    matched: number;
    changed: number;
    /** Left alone because they are sold or in a live checkout. */
    keptSold: number;
    keptHeld: number;
    /** Left alone because somebody else blocked them (house, maintenance...). */
    keptOtherBlock: number;
  }[];
}

const emptyCounts = (): SeatCounts => ({
  physical: 0,
  onSale: 0,
  sold: 0,
  held: 0,
  closed: 0,
  hidden: 0,
  house: 0,
  otherBlocked: 0,
  restrictedView: 0,
  restrictedViewOnSale: 0,
  accessible: 0,
});

/** Add one grouped count to a tally. Exported for the unit test of the bucket rules. */
export function addToCounts(
  c: SeatCounts,
  g: { kind: string; status: string; overrideKind: string | null; liveHold: boolean; n: number },
): void {
  c.physical += g.n;
  if (g.kind === 'WHEELCHAIR' || g.kind === 'COMPANION') c.accessible += g.n;
  if (g.kind === 'RESTRICTED_VIEW') {
    c.restrictedView += g.n;
    if (g.status === 'AVAILABLE') c.restrictedViewOnSale += g.n;
  }
  if (g.status === 'AVAILABLE') c.onSale += g.n;
  else if (g.status === 'SOLD') c.sold += g.n;
  else if (g.status === 'HELD') {
    /* An expired checkout is only waiting for the sweeper: it is nobody's seat. */
    if (g.liveHold) c.held += g.n;
    else c.onSale += g.n;
  } else if (g.overrideKind === 'CLOSED') c.closed += g.n;
  else if (g.overrideKind === 'HIDDEN') c.hidden += g.n;
  else if (g.overrideKind === 'HOUSE') c.house += g.n;
  else c.otherBlocked += g.n;
}

@Injectable()
export class EventSeatAvailabilityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  private async loadOwnedEvent(user: RequestUser, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, organizationId: true },
    });
    if (!event) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    }
    await this.access.assertMember(user, event.organizationId, ORGANIZER_ROLES);
    return event;
  }

  /** The event's dates with reserved seating, limited to `ids` when given. Refuses a stranger. */
  private async sessionsOf(eventId: string, ids?: string[]) {
    const sessions = await this.prisma.eventSession.findMany({
      where: {
        eventId,
        ...(ids
          ? { id: { in: ids } }
          : { startsAt: { gte: new Date() }, status: { notIn: ['CANCELLED', 'COMPLETED'] } }),
        showSeats: { some: {} },
      },
      select: { id: true },
      orderBy: { startsAt: 'asc' },
    });
    if (ids && sessions.length !== new Set(ids).size) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'One of those dates is not part of this event, or has no reserved seating.',
        HttpStatus.BAD_REQUEST,
      );
    }
    return sessions.map((s) => s.id);
  }

  async summary(user: RequestUser, eventId: string, sessionId: string) {
    await this.loadOwnedEvent(user, eventId);
    await this.sessionsOf(eventId, [sessionId]);
    const now = new Date();
    const groups = await this.prisma.$queryRaw<
      {
        section: string;
        sectionOrder: number;
        tier: string | null;
        row: string;
        rowOrder: number;
        kind: string;
        status: string;
        overrideKind: string | null;
        liveHold: boolean;
        n: number;
      }[]
    >`
      SELECT sec."name"       AS "section",
             sec."sortOrder"  AS "sectionOrder",
             sec."tier"       AS "tier",
             r."label"        AS "row",
             r."sortOrder"    AS "rowOrder",
             s."kind"         AS "kind",
             ss."status"      AS "status",
             ss."overrideKind"::text AS "overrideKind",
             (ss."status" = 'HELD' AND ss."holdExpiresAt" > ${now}) AS "liveHold",
             COUNT(*)::int    AS "n"
        FROM "ShowSeat" ss
        JOIN "Seat" s         ON s."id" = ss."seatId"
        JOIN "SeatRow" r      ON r."id" = s."rowId"
        JOIN "SeatSection" sec ON sec."id" = r."sectionId"
       WHERE ss."eventSessionId" = ${sessionId}
         AND s."kind" <> 'GAP'
       GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9
       ORDER BY 2, 5
    `;

    const totals = emptyCounts();
    const sections = new Map<string, EventSeatAvailability['sections'][number]>();
    for (const g of groups) {
      const sec =
        sections.get(g.section) ??
        ({
          name: g.section,
          tier: g.tier,
          rows: [],
          ...emptyCounts(),
        } as EventSeatAvailability['sections'][number]);
      sections.set(g.section, sec);
      let row = sec.rows.find((x) => x.label === g.row);
      if (!row) {
        row = { label: g.row, ...emptyCounts() };
        sec.rows.push(row);
      }
      for (const c of [totals, sec, row]) addToCounts(c, g);
    }
    return {
      eventId,
      sessionId,
      totals,
      sections: [...sections.values()],
    } satisfies EventSeatAvailability;
  }

  async apply(
    user: RequestUser,
    eventId: string,
    input: EventSeatAvailabilityInput,
  ): Promise<EventSeatAvailabilityResult> {
    const event = await this.loadOwnedEvent(user, eventId);
    const sessionIds = await this.sessionsOf(eventId, input.sessionIds);
    const now = new Date();
    const target = targetSql(input.target);

    const result: EventSeatAvailabilityResult = { action: input.action, sessions: [] };
    for (const sessionId of sessionIds) {
      /* What the request names on this date, by state, before anything changes. */
      const before = await this.prisma.$queryRaw<
        { status: string; overrideKind: string | null; liveHold: boolean; n: number }[]
      >`
        SELECT ss."status", ss."overrideKind"::text AS "overrideKind",
               (ss."status" = 'HELD' AND ss."holdExpiresAt" > ${now}) AS "liveHold",
               COUNT(*)::int AS "n"
          FROM "ShowSeat" ss
          JOIN "Seat" s          ON s."id" = ss."seatId"
          JOIN "SeatRow" r       ON r."id" = s."rowId"
          JOIN "SeatSection" sec ON sec."id" = r."sectionId"
         WHERE ss."eventSessionId" = ${sessionId}
           AND s."kind" <> 'GAP'
           AND (${target})
         GROUP BY 1, 2, 3
      `;
      const count = (f: (g: (typeof before)[number]) => boolean) =>
        before.filter(f).reduce((n, g) => n + g.n, 0);

      const changed =
        input.action === 'OPEN'
          ? await this.prisma.$queryRaw<{ id: string }[]>`
              UPDATE "ShowSeat" ss
                 SET "status" = 'AVAILABLE',
                     "overrideKind" = NULL,
                     "overrideReason" = NULL,
                     "overrideByUserId" = NULL,
                     "overrideAt" = NULL,
                     "overrideExpiresAt" = NULL,
                     "version" = ss."version" + 1,
                     "updatedAt" = NOW()
                FROM "Seat" s, "SeatRow" r, "SeatSection" sec
               WHERE s."id" = ss."seatId" AND r."id" = s."rowId" AND sec."id" = r."sectionId"
                 AND ss."eventSessionId" = ${sessionId}
                 AND s."kind" <> 'GAP'
                 AND (${target})
                 AND ss."status" = 'BLOCKED'
                 AND ss."overrideKind"::text IN (${Prisma.join([...OWN_KINDS])})
              RETURNING ss."id"
            `
          : await this.prisma.$queryRaw<{ id: string }[]>`
              UPDATE "ShowSeat" ss
                 SET "status" = 'BLOCKED',
                     "overrideKind" = ${input.action === 'HIDE' ? 'HIDDEN' : 'CLOSED'}::"SeatOverrideKind",
                     "overrideReason" = ${input.reason?.trim() || (input.action === 'HIDE' ? 'Hidden for this event.' : 'Closed for this event.')},
                     "overrideByUserId" = ${user.id},
                     "overrideAt" = ${now},
                     "overrideExpiresAt" = NULL,
                     "holdBookingId" = NULL,
                     "holdExpiresAt" = NULL,
                     "version" = ss."version" + 1,
                     "updatedAt" = NOW()
                FROM "Seat" s, "SeatRow" r, "SeatSection" sec
               WHERE s."id" = ss."seatId" AND r."id" = s."rowId" AND sec."id" = r."sectionId"
                 AND ss."eventSessionId" = ${sessionId}
                 AND s."kind" <> 'GAP'
                 AND (${target})
                 AND (
                   ss."status" = 'AVAILABLE'
                   OR (ss."status" = 'HELD' AND ss."holdExpiresAt" IS NOT NULL AND ss."holdExpiresAt" <= ${now})
                   OR (ss."status" = 'BLOCKED' AND ss."overrideKind"::text IN (${Prisma.join([...OWN_KINDS])}))
                 )
              RETURNING ss."id"
            `;

      result.sessions.push({
        sessionId,
        matched: count(() => true),
        changed: changed.length,
        keptSold: count((g) => g.status === 'SOLD'),
        keptHeld: count((g) => g.status === 'HELD' && g.liveHold),
        keptOtherBlock: count(
          (g) =>
            g.status === 'BLOCKED' &&
            !(OWN_KINDS as readonly string[]).includes(g.overrideKind ?? ''),
        ),
      });
    }

    const changedTotal = result.sessions.reduce((n, s) => n + s.changed, 0);
    if (changedTotal > 0) {
      await this.audit?.record({
        actorUserId: user.id,
        organizationId: event.organizationId,
        action: 'EVENT_SEAT_AVAILABILITY_CHANGED',
        entityType: 'Event',
        entityId: eventId,
        metadata: {
          action: input.action,
          target: input.target,
          reason: input.reason ?? null,
          sessions: result.sessions,
        },
      });
    }
    return result;
  }
}

/**
 * The request's seats as one SQL condition over `sec`, `r` and `s`. Built only from bound
 * values: names are parameters, never text spliced into the statement.
 */
export function targetSql(t: EventSeatAvailabilityInput['target']): Prisma.Sql {
  if (t.everything) return Prisma.sql`TRUE`;
  const parts: Prisma.Sql[] = [];
  if (t.sections?.length) parts.push(Prisma.sql`sec."name" IN (${Prisma.join(t.sections)})`);
  if (t.rows?.length) {
    parts.push(
      Prisma.sql`(sec."name", r."label") IN (${Prisma.join(
        t.rows.map((x) => Prisma.sql`(${x.section}, ${x.row})`),
      )})`,
    );
  }
  if (t.seats?.length) {
    parts.push(
      Prisma.sql`(sec."name", r."label", s."label") IN (${Prisma.join(
        t.seats.map((x) => Prisma.sql`(${x.section}, ${x.row}, ${x.seat})`),
      )})`,
    );
  }
  if (t.restrictedView) parts.push(Prisma.sql`s."kind" = 'RESTRICTED_VIEW'`);
  return parts.length ? Prisma.join(parts, ' OR ') : Prisma.sql`FALSE`;
}
