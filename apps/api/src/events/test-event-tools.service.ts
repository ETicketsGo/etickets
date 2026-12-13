import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  EventStatus,
  TEST_EVENT_DEPENDENCY_SQL,
  TEST_EVENT_REASON_MIN,
  testEventCountsFromRow,
  testEventVerdict,
  type TestEventCounts,
} from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';

type Db = Pick<Prisma.TransactionClient, '$queryRawUnsafe'>;

/** What the admin types to archive or delete: the event's name, and why. */
export interface TestEventActionInput {
  confirmTitle: string;
  reason: string;
}

/**
 * The super admin's test-event tool: flag an event as a test, see what still points at it,
 * archive it, or - when nothing at all does - delete it for good.
 *
 * ── WHY A SEPARATE TOOL ──────────────────────────────────────────────────────────────
 * Demo listings, rehearsals and QA purchases sit next to real events in every admin queue and
 * report. The organizer's "delete" (EventsService.remove) removes only an unseen draft and
 * archives anything a reviewer has seen; it cannot remove a reviewed test event, and it must
 * not, because the same button is in every organizer's hands. This tool is for the platform
 * owner only (SUPER_ADMIN, fresh second factor), and only for an event first FLAGGED as a test,
 * so a real event cannot be removed by a slip of the mouse.
 *
 * ── THE RULES ────────────────────────────────────────────────────────────────────────
 * The counts and the verdict come from `test-event-dependencies.ts` in shared-types, the same
 * definitions the read-only ops script uses. Both actions:
 *  - need the event flagged as a test, the admin to type the event's exact name, and a reason
 *    of at least TEST_EVENT_REASON_MIN characters;
 *  - lock the event row and re-count INSIDE the transaction, so a booking, refund or payout
 *    that lands between the panel and the click is seen (a booking insert waits on the lock);
 *  - write the audit row in the same transaction: actor, reason, status before and after. It
 *    is also the event's history line (EventHistoryService reads these rows);
 *  - answer a retry with the first answer and write nothing new.
 *
 * Archive keeps every row: finance (payouts, settlements, reports, receipts, refunds, exports)
 * reads bookings and money by organization and event id, never by event status, so its totals
 * do not move. The ledger payout path already treats ARCHIVED as finished (payouts.service).
 * Permanent delete is allowed only for DELETABLE and stores the whole event in the audit row
 * first, so the record of what existed survives the row.
 */
@Injectable()
export class TestEventToolsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** The counts for one event, read with the shared statement. */
  async counts(db: Db, eventId: string, now = new Date()): Promise<TestEventCounts> {
    const rows = await db.$queryRawUnsafe<Record<string, unknown>[]>(
      TEST_EVENT_DEPENDENCY_SQL,
      eventId,
      now,
    );
    return testEventCountsFromRow(rows[0]);
  }

  /** The dependency panel: every count, the verdict and what each action would need. */
  async report(eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        title: true,
        status: true,
        testMarkedAt: true,
        testMarkedByUserId: true,
        testReason: true,
        archivedAt: true,
        archivedByUserId: true,
        archiveReason: true,
      },
    });
    if (!event) throw this.notFound();
    const counts = await this.counts(this.prisma, eventId);
    return {
      event,
      counts,
      ...testEventVerdict(counts, {
        testMarked: !!event.testMarkedAt,
        archived: event.status === EventStatus.ARCHIVED,
        status: event.status,
      }),
      reasonMin: TEST_EVENT_REASON_MIN,
    };
  }

  /** Flag (or unflag) an event as a test. Audited; a repeat changes nothing. */
  async setTestMark(admin: RequestUser, eventId: string, marked: boolean, reason: string) {
    const why = this.requireReason(reason);
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, title: true, status: true, organizationId: true, testMarkedAt: true },
    });
    if (!event) throw this.notFound();
    if (!!event.testMarkedAt === marked) {
      return { ok: true, eventId, testMarked: marked, changed: false };
    }
    if (!marked && event.status === EventStatus.ARCHIVED) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This test event is archived. It stays marked as a test so the record says why it was put away.',
        HttpStatus.CONFLICT,
      );
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.event.update({
        where: { id: eventId },
        data: marked
          ? { testMarkedAt: new Date(), testMarkedByUserId: admin.id, testReason: why }
          : { testMarkedAt: null, testMarkedByUserId: null, testReason: null },
      });
      await this.audit.recordInTransaction(tx, {
        actorUserId: admin.id,
        organizationId: event.organizationId,
        action: marked ? 'EVENT_TEST_MARKED' : 'EVENT_TEST_UNMARKED',
        entityType: 'Event',
        entityId: eventId,
        metadata: { title: event.title, status: event.status, reason: why },
      });
    });
    return { ok: true, eventId, testMarked: marked, changed: true };
  }

  /**
   * Archive a test event: hidden from buyers, organizers and every operational admin view,
   * kept in finance. Refused while anything is in flight (see TEST_EVENT_IN_FLIGHT).
   */
  async archive(admin: RequestUser, eventId: string, input: TestEventActionInput) {
    const why = this.requireReason(input.reason);
    const first = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, status: true, testMarkedAt: true },
    });
    if (!first) throw this.notFound();
    /*
      A retry, or a second tab: the same answer, nothing written twice. Only for a TEST event:
      an event archived some other way (an organizer's delete) is not this tool's to answer for.
    */
    if (first.status === EventStatus.ARCHIVED) {
      if (!first.testMarkedAt) throw this.notTest();
      return { ok: true, outcome: 'ARCHIVED' as const, eventId, alreadyDone: true };
    }

    return this.prisma.$transaction(async (tx) => {
      const event = await this.lockEvent(tx, eventId);
      if (event.status === EventStatus.ARCHIVED) {
        if (!event.testMarkedAt) throw this.notTest();
        return { ok: true, outcome: 'ARCHIVED' as const, eventId, alreadyDone: true };
      }
      this.requireTestAndName(event, input.confirmTitle);
      const counts = await this.counts(tx, eventId);
      // `status`: a CANCELLED event is refused here (its money is owed back to buyers).
      const verdict = testEventVerdict(counts, {
        testMarked: true,
        archived: false,
        status: event.status,
      });
      if (verdict.archiveBlockers.length > 0) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          `This event cannot be archived yet. Finish these first: ${verdict.archiveBlockers.join('; ')}.`,
          HttpStatus.CONFLICT,
          { archiveBlockers: verdict.archiveBlockers },
        );
      }
      const archivedAt = new Date();
      await tx.event.update({
        where: { id: eventId },
        data: {
          status: EventStatus.ARCHIVED,
          archivedAt,
          archivedByUserId: admin.id,
          archiveReason: why,
          needsReviewOnResume: false,
        },
      });
      await this.audit.recordInTransaction(tx, {
        actorUserId: admin.id,
        organizationId: event.organizationId,
        action: 'EVENT_TEST_ARCHIVED',
        entityType: 'Event',
        entityId: eventId,
        metadata: {
          title: event.title,
          from: event.status,
          status: EventStatus.ARCHIVED,
          reason: why,
          verdict: verdict.verdict,
          counts,
        },
      });
      return { ok: true, outcome: 'ARCHIVED' as const, eventId, alreadyDone: false };
    });
  }

  /**
   * Delete a test event for good. Only when the verdict is DELETABLE, decided again inside the
   * transaction with the row locked. The whole event goes into the audit row first.
   */
  async permanentlyDelete(admin: RequestUser, eventId: string, input: TestEventActionInput) {
    const why = this.requireReason(input.reason);
    const exists = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true },
    });
    if (!exists) {
      // A retry after it worked: the audit row says so, and the answer is the same.
      const done = await this.prisma.auditLog.findFirst({
        where: { entityType: 'Event', entityId: eventId, action: 'EVENT_TEST_DELETED' },
        select: { id: true },
      });
      if (done) return { ok: true, outcome: 'DELETED' as const, eventId, alreadyDone: true };
      throw this.notFound();
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const event = await this.lockEvent(tx, eventId);
        this.requireTestAndName(event, input.confirmTitle);
        // Asked again with the row locked: anything that landed since the panel was read.
        const counts = await this.counts(tx, eventId);
        const verdict = testEventVerdict(counts, { testMarked: true, archived: false });
        if (verdict.verdict !== 'DELETABLE') {
          throw new AppException(
            ErrorCodes.CONFLICT,
            `This event has records attached, so it can only be archived: ${verdict.reasons.join('; ')}.`,
            HttpStatus.CONFLICT,
            { reasons: verdict.reasons },
          );
        }
        const snapshot = await this.snapshot(tx, eventId);
        await this.audit.recordInTransaction(tx, {
          actorUserId: admin.id,
          organizationId: event.organizationId,
          action: 'EVENT_TEST_DELETED',
          entityType: 'Event',
          entityId: eventId,
          metadata: {
            title: event.title,
            from: event.status,
            status: 'DELETED',
            reason: why,
            verdict: verdict.verdict,
            counts,
            snapshot,
          },
        });
        // Rows that name the event without a foreign key, so nothing is left pointing at it.
        await tx.checkInManifest.deleteMany({ where: { eventId } });
        await tx.checkInDevice.updateMany({
          where: { eventId },
          data: { eventId: null, eventSessionId: null },
        });
        await tx.event.delete({ where: { id: eventId } });
        return { ok: true, outcome: 'DELETED' as const, eventId, alreadyDone: false };
      });
    } catch (err) {
      // P2003: a row the counts do not name still refers to the event. Refuse, never 500.
      if ((err as { code?: string }).code === 'P2003') {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'This event has records attached to it, so it cannot be deleted. Archive it instead.',
          HttpStatus.CONFLICT,
        );
      }
      throw err;
    }
  }

  /** The event row, locked until the transaction ends. A booking insert waits on this lock. */
  private async lockEvent(tx: Prisma.TransactionClient, eventId: string) {
    const rows = await tx.$queryRaw<
      {
        id: string;
        title: string;
        status: string;
        organizationId: string;
        testMarkedAt: Date | null;
      }[]
    >`SELECT id, title, status::text AS status, "organizationId", "testMarkedAt"
      FROM "Event" WHERE id = ${eventId} FOR UPDATE`;
    if (!rows[0]) throw this.notFound();
    return rows[0];
  }

  private requireTestAndName(
    event: { title: string; testMarkedAt: Date | null },
    confirmTitle: string,
  ) {
    if (!event.testMarkedAt) throw this.notTest();
    if ((confirmTitle ?? '').trim() !== event.title.trim()) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Type the event name exactly as it is shown to confirm.',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  private requireReason(reason: string): string {
    const why = (reason ?? '').trim();
    if (why.length < TEST_EVENT_REASON_MIN) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        `Give a reason of at least ${TEST_EVENT_REASON_MIN} characters.`,
        HttpStatus.BAD_REQUEST,
      );
    }
    return why.slice(0, 500);
  }

  /** Everything the event owned that the delete takes with it, for the audit row. */
  private async snapshot(tx: Prisma.TransactionClient, eventId: string) {
    const event = await tx.event.findUnique({
      where: { id: eventId },
      include: {
        sessions: {
          include: {
            ticketTypes: { include: { inventory: true } },
          },
        },
        images: true,
        addOns: true,
        bundles: true,
      },
    });
    // Dates as ISO strings, so the audit JSON reads the same everywhere.
    return JSON.parse(JSON.stringify(event)) as Record<string, unknown>;
  }

  private notTest() {
    return new AppException(
      ErrorCodes.CONFLICT,
      'Only an event marked as a test can be archived or deleted here. Mark it as a test first.',
      HttpStatus.CONFLICT,
    );
  }

  private notFound() {
    return new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
  }
}
