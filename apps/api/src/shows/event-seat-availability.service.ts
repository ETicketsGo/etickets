import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Role } from '@eticketsgo/shared-types';
import type { EventSeatAvailabilityInput } from '@eticketsgo/validation';
import { PrismaService } from '../prisma/prisma.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { AppException, ErrorCodes } from '../common/errors';
import { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../common/decorators';
import { IN_PART_SOLD_UNIT } from '../inventory/whole-rows';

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
  /** Free seats of a box, table or booth that has a sold seat: not on sale (whole-rows.ts). */
  partSoldUnits: number;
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
  partSoldUnits: 0,
});

/** Add one grouped count to a tally. Exported for the unit test of the bucket rules. */
export function addToCounts(
  c: SeatCounts,
  g: {
    kind: string;
    status: string;
    overrideKind: string | null;
    liveHold: boolean;
    partSold?: boolean;
    n: number;
  },
): void {
  c.physical += g.n;
  if (g.kind === 'WHEELCHAIR' || g.kind === 'COMPANION') c.accessible += g.n;
  const free = g.status === 'AVAILABLE' || (g.status === 'HELD' && !g.liveHold);
  if (free && g.partSold) {
    c.partSoldUnits += g.n;
    return;
  }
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
  private async sessionsOf(eventId: string, ids?: string[], forChange = false) {
    const live = {
      startsAt: { gte: new Date() },
      status: { notIn: ['CANCELLED', 'COMPLETED'] as ('CANCELLED' | 'COMPLETED')[] },
    };
    const sessions = await this.prisma.eventSession.findMany({
      where: {
        eventId,
        /* Reading an old date is fine; changing what a cancelled or past date sells is not. */
        ...(ids ? { id: { in: ids }, ...(forChange ? live : {}) } : live),
        showSeats: { some: {} },
      },
      select: { id: true },
      orderBy: { startsAt: 'asc' },
    });
    if (ids && sessions.length !== new Set(ids).size) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        forChange
          ? 'One of those dates is not part of this event, has passed, was cancelled, or has no reserved seating.'
          : 'One of those dates is not part of this event, or has no reserved seating.',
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
        partSold: boolean;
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
             (ss."status" IN ('AVAILABLE', 'HELD') AND ${IN_PART_SOLD_UNIT}) AS "partSold",
             COUNT(*)::int    AS "n"
        FROM "ShowSeat" ss
        JOIN "Seat" s         ON s."id" = ss."seatId"
        JOIN "SeatRow" r      ON r."id" = s."rowId"
        JOIN "SeatSection" sec ON sec."id" = r."sectionId"
       WHERE ss."eventSessionId" = ${sessionId}
         AND s."kind" <> 'GAP'
       GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10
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
    const sessionIds = await this.sessionsOf(eventId, input.sessionIds, true);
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
          ? await this.open(sessionId, input.target)
          : await this.close(sessionId, input, user.id, now);

      result.sessions.push({
        sessionId,
        matched: count(() => true),
        changed,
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

  /**
   * Close or hide the named seats on one date. Every named seat remembers the event's choice
   * (`eventClosedKind`), whatever its status, so a sold or held seat goes back closed when it
   * is next freed (see free-seat.ts). Only a free seat (on sale, a lapsed checkout, or already
   * closed or hidden here) is blocked now. The CASEs read the row as it is once the lock is
   * taken, so a seat a buyer held a moment earlier stays with that buyer. Returns how many
   * seats are now blocked by this request.
   */
  private async close(
    sessionId: string,
    input: EventSeatAvailabilityInput,
    userId: string,
    now: Date,
  ): Promise<number> {
    const kind = input.action === 'HIDE' ? 'HIDDEN' : 'CLOSED';
    const reason =
      input.reason?.trim() ||
      (kind === 'HIDDEN' ? 'Hidden for this event.' : 'Closed for this event.');
    const free = Prisma.sql`(
      ss."status" = 'AVAILABLE'
      OR (ss."status" = 'HELD' AND ss."holdExpiresAt" IS NOT NULL AND ss."holdExpiresAt" <= ${now})
      OR (ss."status" = 'BLOCKED' AND ss."overrideKind"::text IN (${Prisma.join([...OWN_KINDS])}))
    )`;
    const rows = await this.prisma.$queryRaw<{ taken: boolean }[]>`
      UPDATE "ShowSeat" ss
         SET "eventClosedKind"   = ${kind}::"SeatOverrideKind",
             "status"            = CASE WHEN ${free} THEN 'BLOCKED' ELSE ss."status" END,
             "overrideKind"      = CASE WHEN ${free} THEN ${kind}::"SeatOverrideKind" ELSE ss."overrideKind" END,
             "overrideReason"    = CASE WHEN ${free} THEN ${reason} ELSE ss."overrideReason" END,
             "overrideByUserId"  = CASE WHEN ${free} THEN ${userId} ELSE ss."overrideByUserId" END,
             "overrideAt"        = CASE WHEN ${free} THEN ${now} ELSE ss."overrideAt" END,
             "overrideExpiresAt" = CASE WHEN ${free} THEN NULL ELSE ss."overrideExpiresAt" END,
             "holdBookingId"     = CASE WHEN ${free} THEN NULL ELSE ss."holdBookingId" END,
             "holdExpiresAt"     = CASE WHEN ${free} THEN NULL ELSE ss."holdExpiresAt" END,
             "version"           = ss."version" + 1,
             "updatedAt"         = NOW()
        FROM "Seat" s, "SeatRow" r, "SeatSection" sec
       WHERE s."id" = ss."seatId" AND r."id" = s."rowId" AND sec."id" = r."sectionId"
         AND ss."eventSessionId" = ${sessionId}
         AND s."kind" <> 'GAP'
         AND (${targetSql(input.target)})
      RETURNING (ss."status" = 'BLOCKED' AND ss."overrideKind"::text = ${kind}) AS "taken"
    `;
    return rows.filter((r) => r.taken).length;
  }

  /**
   * Open the named seats on one date: lift what this feature closed or hid, and forget the
   * event's choice on every named seat (so a sold one goes back on sale if it is refunded).
   * Never lifts another block. Restricted-view seats open only when asked for by name, and
   * only where the seats around them are open, so "sell restricted view" does not reopen a
   * block the organizer closed. Returns how many seats went on sale.
   */
  private async open(
    sessionId: string,
    target: EventSeatAvailabilityInput['target'],
  ): Promise<number> {
    const own = Prisma.join([...OWN_KINDS]);
    const places = { ...target, restrictedView: false };
    const ordinary = targetSql(places);
    const closedSeat = Prisma.sql`(
      ss2."eventClosedKind" IS NOT NULL
      OR (ss2."status" = 'BLOCKED' AND ss2."overrideKind"::text IN (${own}))
    )`;
    const restricted = Prisma.sql`(
      s."kind" = 'RESTRICTED_VIEW'
      AND (${hasPlace(target) ? ordinary : Prisma.sql`TRUE`})
      /*
        Its row is not wholly closed: some ordinary seat of the row is open or opened by this
        request (a single closed seat does not keep the row's restricted seats shut). A row
        with no ordinary seats falls to the block rule below.
      */
      AND (
        NOT EXISTS (
          SELECT 1 FROM "Seat" s2
           WHERE s2."rowId" = s."rowId" AND s2."kind" NOT IN ('RESTRICTED_VIEW', 'GAP')
        )
        OR EXISTS (
          SELECT 1 FROM "Seat" s2
            JOIN "ShowSeat" ss2 ON ss2."seatId" = s2."id" AND ss2."eventSessionId" = ${sessionId}
           WHERE s2."rowId" = s."rowId"
             AND s2."kind" NOT IN ('RESTRICTED_VIEW', 'GAP')
             AND (NOT ${closedSeat} OR (${targetSql(places, { seat: 's2', row: 'r' })}))
        )
      )
      /* And its block is not wholly closed (a row of only restricted seats in a closed block). */
      AND (
        NOT EXISTS (
          SELECT 1 FROM "SeatRow" r2 JOIN "Seat" s2 ON s2."rowId" = r2."id"
           WHERE r2."sectionId" = sec."id" AND s2."kind" NOT IN ('RESTRICTED_VIEW', 'GAP')
        )
        OR EXISTS (
          SELECT 1 FROM "SeatRow" r2
            JOIN "Seat" s2 ON s2."rowId" = r2."id"
            JOIN "ShowSeat" ss2 ON ss2."seatId" = s2."id" AND ss2."eventSessionId" = ${sessionId}
           WHERE r2."sectionId" = sec."id"
             AND s2."kind" NOT IN ('RESTRICTED_VIEW', 'GAP')
             AND (NOT ${closedSeat} OR (${targetSql(places, { seat: 's2', row: 'r2' })}))
        )
      )
    )`;
    const named = target.restrictedView
      ? Prisma.sql`((s."kind" <> 'RESTRICTED_VIEW' AND (${ordinary})) OR ${restricted})`
      : Prisma.sql`(s."kind" <> 'RESTRICTED_VIEW' AND (${ordinary}))`;
    const ours = Prisma.sql`(ss."status" = 'BLOCKED' AND ss."overrideKind"::text IN (${own}))`;
    const rows = await this.prisma.$queryRaw<{ status: string }[]>`
      UPDATE "ShowSeat" ss
         SET "eventClosedKind"   = NULL,
             "status"            = CASE WHEN ${ours} THEN 'AVAILABLE' ELSE ss."status" END,
             "overrideKind"      = CASE WHEN ${ours} THEN NULL ELSE ss."overrideKind" END,
             "overrideReason"    = CASE WHEN ${ours} THEN NULL ELSE ss."overrideReason" END,
             "overrideByUserId"  = CASE WHEN ${ours} THEN NULL ELSE ss."overrideByUserId" END,
             "overrideAt"        = CASE WHEN ${ours} THEN NULL ELSE ss."overrideAt" END,
             "overrideExpiresAt" = CASE WHEN ${ours} THEN NULL ELSE ss."overrideExpiresAt" END,
             "version"           = ss."version" + 1,
             "updatedAt"         = NOW()
        FROM "Seat" s, "SeatRow" r, "SeatSection" sec
       WHERE s."id" = ss."seatId" AND r."id" = s."rowId" AND sec."id" = r."sectionId"
         AND ss."eventSessionId" = ${sessionId}
         AND s."kind" <> 'GAP'
         AND (ss."eventClosedKind" IS NOT NULL OR ${ours})
         AND ${named}
      RETURNING ss."status"
    `;
    return rows.filter((r) => r.status === 'AVAILABLE').length;
  }
}

/**
 * The request's seats as one SQL condition over `sec`, `r` and `s`. Built only from bound
 * values: names are parameters, never text spliced into the statement.
 */
export function targetSql(
  t: EventSeatAvailabilityInput['target'],
  alias: { seat?: string; row?: string } = {},
): Prisma.Sql {
  const s = Prisma.raw(alias.seat ?? 's');
  const r = Prisma.raw(alias.row ?? 'r');
  if (t.everything) return Prisma.sql`TRUE`;
  const parts: Prisma.Sql[] = [];
  if (t.sections?.length) parts.push(Prisma.sql`sec."name" IN (${Prisma.join(t.sections)})`);
  if (t.rows?.length) {
    parts.push(
      Prisma.sql`(sec."name", ${r}."label") IN (${Prisma.join(
        t.rows.map((x) => Prisma.sql`(${x.section}, ${x.row})`),
      )})`,
    );
  }
  if (t.seats?.length) {
    parts.push(
      Prisma.sql`(sec."name", ${r}."label", ${s}."label") IN (${Prisma.join(
        t.seats.map((x) => Prisma.sql`(${x.section}, ${x.row}, ${x.seat})`),
      )})`,
    );
  }
  if (t.restrictedView) parts.push(Prisma.sql`${s}."kind" = 'RESTRICTED_VIEW'`);
  return parts.length ? Prisma.join(parts, ' OR ') : Prisma.sql`FALSE`;
}

/** Whether the request names any place (everything, a block, a row or a seat). */
function hasPlace(t: EventSeatAvailabilityInput['target']): boolean {
  return Boolean(t.everything || t.sections?.length || t.rows?.length || t.seats?.length);
}
