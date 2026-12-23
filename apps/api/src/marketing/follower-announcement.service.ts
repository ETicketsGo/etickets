import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { EventStatus, Role, venueZone, withShareSource } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { NotificationService } from '../notifications/notification.service';
import { SaleEligibilityService } from '../pricing/cinema-policy/sale-eligibility.service';
import { AppException, ErrorCodes } from '../common/errors';
import { redirectUrl } from '../common/console-urls';
import type { RequestUser } from '../common/decorators';
import {
  ANNOUNCEMENTS_PER_WINDOW,
  ANNOUNCEMENT_TYPE,
  ANNOUNCEMENT_WINDOW_DAYS,
  announcementSendAt,
  followerPushCountSql,
  followerPushEnabled,
  followerPushPageSql,
  windowStart,
} from './follower-announcement-rules';
import { PAID_STATUSES } from './share-results';

const MANAGERS: string[] = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER];
const PAGE = 1000;
/**
 * A QUEUED announcement whose recipient count was never written after this long had its worker
 * stop mid-send. It is picked up again; the per-recipient dedupe key makes the re-run add only
 * the pushes that are missing.
 */
export const STUCK_AFTER_MS = 10 * 60_000;

const fail = (code: string, message: string, status: HttpStatus) =>
  new AppException(code, message, status);

/** Why "Tell your followers" cannot be used for an event right now, in the organizer's words. */
export type AnnouncementBlock =
  | 'ORG_NOT_APPROVED'
  | 'EVENT_NOT_PUBLISHED'
  | 'EVENT_NOT_SELLING'
  | 'NO_UPCOMING_SHOW'
  | 'NO_TIME_ZONE'
  | 'ALREADY_SENT'
  | 'WEEKLY_LIMIT'
  | 'NO_RECIPIENTS';

const BLOCK_TEXT: Record<AnnouncementBlock, string> = {
  ORG_NOT_APPROVED: 'Your organization must be approved before you can message followers.',
  EVENT_NOT_PUBLISHED: 'Publish this event first.',
  EVENT_NOT_SELLING: 'This event is not selling tickets right now.',
  NO_UPCOMING_SHOW: 'This event has no upcoming date.',
  NO_TIME_ZONE: 'Set the venue time zone first, so the push is not sent at night.',
  ALREADY_SENT: 'You have already told your followers about this event.',
  WEEKLY_LIMIT: `You can send ${ANNOUNCEMENTS_PER_WINDOW} follower pushes in any ${ANNOUNCEMENT_WINDOW_DAYS} days. Try again later.`,
  NO_RECIPIENTS:
    'None of your followers has turned on app notifications for you yet. They can do it on your page in the app.',
};

const BLOCK_ERROR: Record<AnnouncementBlock, { code: string; status: HttpStatus }> = {
  ORG_NOT_APPROVED: { code: ErrorCodes.ORGANIZATION_NOT_APPROVED, status: HttpStatus.FORBIDDEN },
  EVENT_NOT_PUBLISHED: { code: ErrorCodes.EVENT_NOT_PUBLISHED, status: HttpStatus.BAD_REQUEST },
  EVENT_NOT_SELLING: { code: ErrorCodes.VALIDATION_FAILED, status: HttpStatus.BAD_REQUEST },
  NO_UPCOMING_SHOW: { code: ErrorCodes.VALIDATION_FAILED, status: HttpStatus.BAD_REQUEST },
  NO_TIME_ZONE: { code: ErrorCodes.VALIDATION_FAILED, status: HttpStatus.BAD_REQUEST },
  ALREADY_SENT: { code: ErrorCodes.CONFLICT, status: HttpStatus.CONFLICT },
  WEEKLY_LIMIT: { code: ErrorCodes.RATE_LIMITED, status: HttpStatus.TOO_MANY_REQUESTS },
  NO_RECIPIENTS: { code: ErrorCodes.VALIDATION_FAILED, status: HttpStatus.BAD_REQUEST },
};

interface EventFacts {
  id: string;
  slug: string;
  title: string;
  organizationId: string;
  orgName: string;
  orgStatus: string;
  status: string;
  timeZone: string | null;
  nextStartsAt: Date | null;
}

/**
 * "Tell your followers": one fixed push (notification type ORGANIZER_ANNOUNCEMENT) about one
 * event to the followers who turned on app notifications for this organization. The organizer sees a COUNT and confirms;
 * nobody's name or address leaves the database. Who qualifies is follower-announcement-rules.ts;
 * the words are push-content.ts.
 *
 * ── LIMITS, ALL ON THE SERVER ──────────────────────────────────────────────────────
 *   - FOLLOWER_PUSH_ANNOUNCEMENTS_ENABLED must be "true" (unset is off and refuses).
 *   - Only an ACTIVE owner or manager seat of this organization; platform staff cannot send.
 *   - The organization is APPROVED (so not suspended), the event PUBLISHED and selling.
 *   - One announcement per event (unique index), at most 2 per organization in 7 rolling days
 *     (checked under a per-organization lock, so two tabs cannot both take the last one).
 *   - Never 21:00-09:00 at the venue: confirmed then, it waits for 09:00.
 *
 * ── HOW IT IS SENT ─────────────────────────────────────────────────────────────────
 * Confirming writes one row. The worker (dispatchDue) checks the event and the organization
 * again at send time, applies the recipient rule AGAIN (a person who withdrew overnight is not
 * sent to), and writes ordinary PENDING push notifications that the notification sweep
 * delivers. A push failure is recorded on those rows and can affect nothing else.
 */
@Injectable()
export class FollowerAnnouncementService {
  private readonly logger = new Logger('FollowerAnnouncement');

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly access: OrgAccessService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
    private readonly eligibility: SaleEligibilityService,
  ) {}

  enabled(): boolean {
    return followerPushEnabled(this.config.get<string>('FOLLOWER_PUSH_ANNOUNCEMENTS_ENABLED'));
  }

  private assertEnabled(): void {
    if (!this.enabled()) {
      throw fail(
        ErrorCodes.FORBIDDEN,
        'Follower pushes are not switched on yet.',
        HttpStatus.FORBIDDEN,
      );
    }
  }

  /**
   * A real owner or manager seat. assertMember also lets audited platform staff through; a
   * marketing push on an organizer's behalf is not something staff do, so this asks again.
   */
  private async assertManagerSeat(user: RequestUser, organizationId: string): Promise<void> {
    await this.access.assertMember(user, organizationId, MANAGERS as Role[]);
    const seat = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId, userId: user.id } },
      select: { role: true, status: true },
    });
    if (!seat || seat.status !== 'ACTIVE' || !MANAGERS.includes(seat.role)) {
      throw fail(
        ErrorCodes.FORBIDDEN,
        'Only an owner or manager of this organization can message its followers.',
        HttpStatus.FORBIDDEN,
      );
    }
  }

  private async eventFacts(
    organizationId: string,
    eventId: string,
    now: Date,
  ): Promise<EventFacts> {
    const e = await this.prisma.event.findFirst({
      where: { id: eventId, organizationId },
      select: {
        id: true,
        slug: true,
        title: true,
        status: true,
        organizationId: true,
        organization: { select: { name: true, status: true } },
        venue: { select: { timezone: true, country: true } },
        sessions: {
          where: { startsAt: { gt: now }, status: { notIn: ['CANCELLED', 'COMPLETED'] } },
          orderBy: { startsAt: 'asc' },
          take: 1,
          select: { startsAt: true },
        },
      },
    });
    // Another organization's event is not distinguished from one that does not exist.
    if (!e) throw fail(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    return {
      id: e.id,
      slug: e.slug,
      title: e.title,
      organizationId: e.organizationId,
      orgName: e.organization.name,
      orgStatus: e.organization.status,
      status: e.status,
      timeZone: venueZone(e.venue?.timezone, e.venue?.country),
      nextStartsAt: e.sessions[0]?.startsAt ?? null,
    };
  }

  /** The first thing that stops this event being announced, ignoring the recipient count. */
  private async eventBlock(f: EventFacts, now: Date): Promise<AnnouncementBlock | null> {
    if (f.orgStatus !== 'APPROVED') return 'ORG_NOT_APPROVED';
    if (f.status !== EventStatus.PUBLISHED) return 'EVENT_NOT_PUBLISHED';
    if (!f.nextStartsAt) return 'NO_UPCOMING_SHOW';
    if (!f.timeZone) return 'NO_TIME_ZONE';
    const [state] = await this.eligibility.eventStates(
      [{ id: f.id, status: f.status, organizationSuspended: false }],
      now,
    );
    if (!state || (state.state !== 'SELLING' && state.state !== 'PARTIAL')) {
      return 'EVENT_NOT_SELLING';
    }
    return null;
  }

  private async usedInWindow(
    db: Prisma.TransactionClient | PrismaService,
    organizationId: string,
    now: Date,
  ): Promise<number> {
    return db.organizerAnnouncement.count({
      where: {
        organizationId,
        createdAt: { gte: windowStart(now) },
        status: { not: 'SKIPPED' },
      },
    });
  }

  /** How many followers would get it now. A number only. */
  async recipientCount(organizationId: string): Promise<number> {
    const rows = await this.prisma.$queryRaw<{ n: number }[]>(followerPushCountSql(organizationId));
    return rows[0]?.n ?? 0;
  }

  // ── The organizer's side ─────────────────────────────────────────────────────

  /** What the Promote page shows: the count, whether it can be sent, and any earlier send. */
  async preview(user: RequestUser, organizationId: string, eventId: string, now = new Date()) {
    await this.access.assertMember(user, organizationId, MANAGERS as Role[]);
    if (!this.enabled()) return { enabled: false as const };
    const facts = await this.eventFacts(organizationId, eventId, now);
    const existing = await this.prisma.organizerAnnouncement.findUnique({
      where: { eventId: facts.id },
    });
    const used = await this.usedInWindow(this.prisma, organizationId, now);
    // A SKIPPED one sent nothing, so it does not use up the event: it can be confirmed again.
    let block: AnnouncementBlock | null =
      existing && existing.status !== 'SKIPPED' ? 'ALREADY_SENT' : null;
    block ??= await this.eventBlock(facts, now);
    if (!block && used >= ANNOUNCEMENTS_PER_WINDOW) block = 'WEEKLY_LIMIT';
    const recipients = await this.recipientCount(organizationId);
    if (!block && recipients === 0) block = 'NO_RECIPIENTS';
    return {
      enabled: true as const,
      recipients,
      canSend: block === null,
      block,
      blockText: block ? BLOCK_TEXT[block] : null,
      usedInWindow: used,
      limit: ANNOUNCEMENTS_PER_WINDOW,
      windowDays: ANNOUNCEMENT_WINDOW_DAYS,
      /** When it would go out if confirmed now (09:00 venue time during quiet hours). */
      sendAt: facts.timeZone ? announcementSendAt(now, facts.timeZone).toISOString() : null,
      timeZone: facts.timeZone,
      preview: {
        title: `New from ${facts.orgName}`,
        eventTitle: facts.title,
        startsAt: facts.nextStartsAt?.toISOString() ?? null,
      },
      announcement: existing ? await this.summary(existing) : null,
    };
  }

  /** Confirm. Every rule is checked again here; the preview decides nothing. */
  async confirm(user: RequestUser, organizationId: string, eventId: string, now = new Date()) {
    this.assertEnabled();
    await this.assertManagerSeat(user, organizationId);
    const facts = await this.eventFacts(organizationId, eventId, now);
    const block = await this.eventBlock(facts, now);
    if (block) throw this.blocked(block);
    const recipients = await this.recipientCount(organizationId);
    if (recipients === 0) throw this.blocked('NO_RECIPIENTS');
    const sendAt = announcementSendAt(now, facts.timeZone as string);

    let created;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        // One organization at a time, so the weekly count cannot be raced past the limit.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`org-announcement:${organizationId}`}))`;
        const existing = await tx.organizerAnnouncement.findUnique({
          where: { eventId: facts.id },
        });
        if (existing && existing.status !== 'SKIPPED') throw this.blocked('ALREADY_SENT');
        if ((await this.usedInWindow(tx, organizationId, now)) >= ANNOUNCEMENTS_PER_WINDOW) {
          throw this.blocked('WEEKLY_LIMIT');
        }
        const data = {
          sendAt,
          eligibleAtConfirm: recipients,
          requestedByUserId: user.id,
          createdAt: now,
        };
        if (existing) {
          // A skipped one wrote no pushes, so its row is reused as a fresh confirmation.
          return tx.organizerAnnouncement.update({
            where: { id: existing.id },
            data: {
              ...data,
              status: 'SCHEDULED',
              skipReason: null,
              queuedAt: null,
              queuedCount: null,
            },
          });
        }
        return tx.organizerAnnouncement.create({
          data: { ...data, organizationId, eventId: facts.id },
        });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw this.blocked('ALREADY_SENT');
      }
      throw err;
    }
    await this.audit.record({
      actorUserId: user.id,
      organizationId,
      action: 'FOLLOWER_PUSH_CONFIRMED',
      entityType: 'Event',
      entityId: facts.id,
      metadata: { announcementId: created.id, recipients, sendAt: sendAt.toISOString() },
    });
    return this.summary(created);
  }

  private blocked(block: AnnouncementBlock): AppException {
    const e = BLOCK_ERROR[block];
    return fail(e.code, BLOCK_TEXT[block], e.status);
  }

  /** Every announcement of the organization, newest first, with delivery counts and sales. */
  async results(user: RequestUser, organizationId: string) {
    await this.access.assertMember(user, organizationId, MANAGERS as Role[]);
    if (!this.enabled()) return { enabled: false as const, announcements: [] };
    const rows = await this.prisma.organizerAnnouncement.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { event: { select: { title: true } } },
    });
    const sales = await this.pushSales(
      organizationId,
      rows.map((r) => r.eventId),
    );
    const announcements = [];
    for (const r of rows) {
      announcements.push({
        ...(await this.summary(r)),
        eventTitle: r.event.title,
        sales: sales.get(r.eventId) ?? [],
      });
    }
    return { enabled: true as const, announcements };
  }

  /**
   * Confirmed bookings tagged `push` for these events, per currency (never added across
   * currencies). Ticket value before refunds: subtotal less discount, the same figure the share
   * report and campaign attribution use.
   */
  private async pushSales(organizationId: string, eventIds: string[]) {
    const out = new Map<
      string,
      { currency: string; bookings: number; tickets: number; ticketRevenueMinor: number }[]
    >();
    if (eventIds.length === 0) return out;
    const rows = await this.prisma.$queryRaw<
      {
        eventId: string;
        currency: string;
        bookings: number;
        tickets: number;
        revenue: bigint | number | string;
      }[]
    >(Prisma.sql`
      SELECT b."eventId" AS "eventId", b.currency AS currency, count(*)::int AS bookings,
             COALESCE(sum(t.tickets), 0)::int AS tickets,
             COALESCE(sum(b."subtotalMinor" - b."discountMinor"), 0)::bigint AS revenue
      FROM "Booking" b
      LEFT JOIN LATERAL (
        SELECT COALESCE(sum(bi.quantity), 0) AS tickets
        FROM "BookingItem" bi WHERE bi."bookingId" = b.id AND bi.kind = 'TICKET'
      ) t ON true
      WHERE b."organizationId" = ${organizationId}
        AND b."eventId" IN (${Prisma.join(eventIds)})
        AND b.source = 'push'
        AND b.status IN ${PAID_STATUSES}
        AND b."confirmedAt" IS NOT NULL
      GROUP BY b."eventId", b.currency
      ORDER BY b.currency`);
    for (const r of rows) {
      const list = out.get(r.eventId) ?? [];
      list.push({
        currency: r.currency,
        bookings: Number(r.bookings),
        tickets: Number(r.tickets),
        ticketRevenueMinor: Number(r.revenue),
      });
      out.set(r.eventId, list);
    }
    return out;
  }

  /** The organizer-facing shape of one announcement, with counts from its push rows. */
  private async summary(a: {
    id: string;
    eventId: string;
    status: string;
    sendAt: Date;
    eligibleAtConfirm: number;
    queuedCount: number | null;
    queuedAt: Date | null;
    skipReason: string | null;
    createdAt: Date;
  }) {
    let sent = 0;
    let failed = 0;
    let pending = 0;
    if (a.queuedAt) {
      // The type index keeps this to announcement rows; the payload picks out this one's.
      const rows = await this.prisma.$queryRaw<{ status: string; n: number }[]>(Prisma.sql`
        SELECT status, count(*)::int AS n FROM "Notification"
        WHERE type::text = ${ANNOUNCEMENT_TYPE}
          AND payload->>'announcementId' = ${a.id}
        GROUP BY status`);
      for (const r of rows) {
        if (r.status === 'SENT') sent += r.n;
        else if (r.status === 'PENDING' || r.status === 'SCHEDULED') pending += r.n;
        else failed += r.n;
      }
    }
    return {
      id: a.id,
      eventId: a.eventId,
      status: a.status,
      sendAt: a.sendAt.toISOString(),
      confirmedAt: a.createdAt.toISOString(),
      eligible: a.eligibleAtConfirm,
      queued: a.queuedCount,
      sent,
      failed,
      pending,
      /** Taps are not reported by the app, so opens are not counted. */
      opened: null,
      skipReason: a.skipReason,
    };
  }

  // ── The worker's side ────────────────────────────────────────────────────────

  /** How many push rows this announcement has, however many runs wrote them. */
  private async pushRows(announcementId: string): Promise<number> {
    const rows = await this.prisma.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM "Notification"
      WHERE type::text = ${ANNOUNCEMENT_TYPE}
        AND payload->>'announcementId' = ${announcementId}`);
    return rows[0]?.n ?? 0;
  }

  /**
   * Send every confirmed announcement whose time has come. Each one is claimed by a guarded
   * update, so two workers cannot both send it. The event, the organization and the switch are
   * checked again; if any no longer allows it, it is SKIPPED with the reason and nothing is sent
   * (and the event is free to be announced again later). A late tick that lands in quiet hours
   * moves it to the next 09:00 instead of sending at night. Finally, any send whose worker
   * stopped part-way is finished.
   */
  async dispatchDue(now = new Date()): Promise<{
    queued: number;
    skipped: number;
    rescheduled: number;
    resumed: number;
    pushes: number;
  }> {
    const summary = { queued: 0, skipped: 0, rescheduled: 0, resumed: 0, pushes: 0 };
    const due = await this.prisma.organizerAnnouncement.findMany({
      where: { status: 'SCHEDULED', sendAt: { lte: now } },
      orderBy: { sendAt: 'asc' },
      take: 20,
      select: { id: true, organizationId: true, eventId: true },
    });
    for (const a of due) {
      try {
        await this.dispatchOne(a, now, summary);
      } catch (err) {
        // One announcement's failure must not stop the others.
        this.logger.warn(
          `announcement ${a.id} not sent: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const stuck = await this.prisma.organizerAnnouncement.findMany({
      where: {
        status: 'QUEUED',
        queuedCount: null,
        updatedAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) },
      },
      orderBy: { updatedAt: 'asc' },
      take: 20,
      select: { id: true, organizationId: true, eventId: true, updatedAt: true },
    });
    for (const a of stuck) {
      try {
        // Re-claimed by moving updatedAt, so a second worker's guard no longer matches.
        const claim = await this.prisma.organizerAnnouncement.updateMany({
          where: { id: a.id, status: 'QUEUED', queuedCount: null, updatedAt: a.updatedAt },
          data: { updatedAt: now },
        });
        if (!claim.count) continue;
        const facts = await this.eventFacts(a.organizationId, a.eventId, now);
        const block = !this.enabled() ? 'SWITCHED_OFF' : await this.eventBlock(facts, now);
        if (block) {
          // Switched off, or the event stopped selling since: send no more, record what went out.
          await this.prisma.organizerAnnouncement.update({
            where: { id: a.id },
            data: { queuedCount: await this.pushRows(a.id) },
          });
          continue;
        }
        // eventBlock guarantees a time zone. Night at the venue: the rest waits for 09:00. Back
        // to SCHEDULED, so the normal dispatch picks it up then; the dedupe key keeps the pushes
        // already written from being written twice.
        const sendAt = announcementSendAt(now, facts.timeZone as string);
        if (sendAt.getTime() > now.getTime()) {
          // Guarded by the claim, so a change made to the row meanwhile is never overwritten.
          const parked = await this.prisma.organizerAnnouncement.updateMany({
            where: { id: a.id, status: 'QUEUED', queuedCount: null, updatedAt: now },
            data: { status: 'SCHEDULED', sendAt },
          });
          if (parked.count) summary.rescheduled += 1;
          continue;
        }
        summary.pushes += await this.fanOut(a, facts);
        summary.resumed += 1;
      } catch (err) {
        this.logger.warn(
          `announcement ${a.id} not resumed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return summary;
  }

  private async dispatchOne(
    a: { id: string; organizationId: string; eventId: string },
    now: Date,
    summary: { queued: number; skipped: number; rescheduled: number; pushes: number },
  ): Promise<void> {
    const facts = await this.eventFacts(a.organizationId, a.eventId, now);
    const block = !this.enabled() ? 'SWITCHED_OFF' : await this.eventBlock(facts, now);
    if (block) {
      // A row a stalled re-run parked for 09:00 may already have sent some pushes. That is not
      // "sent nothing": it stays QUEUED with the real count, so the event stays used and a second
      // announcement (a new dedupe key) cannot reach the same people again.
      const sent = await this.pushRows(a.id);
      const r = await this.prisma.organizerAnnouncement.updateMany({
        where: { id: a.id, status: 'SCHEDULED' },
        data:
          sent > 0
            ? { status: 'QUEUED', queuedCount: sent }
            : { status: 'SKIPPED', skipReason: block, queuedAt: null },
      });
      if (r.count && sent === 0) summary.skipped += 1;
      return;
    }
    // eventBlock guarantees a time zone. A tick that is late into the night waits for 09:00.
    const sendAt = announcementSendAt(now, facts.timeZone as string);
    if (sendAt.getTime() > now.getTime()) {
      const r = await this.prisma.organizerAnnouncement.updateMany({
        where: { id: a.id, status: 'SCHEDULED' },
        data: { sendAt },
      });
      if (r.count) summary.rescheduled += 1;
      return;
    }
    // Claim it. Only the worker whose update matched goes on to write the pushes.
    const claim = await this.prisma.organizerAnnouncement.updateMany({
      where: { id: a.id, status: 'SCHEDULED' },
      data: { status: 'QUEUED', queuedAt: now },
    });
    if (!claim.count) return;
    summary.pushes += await this.fanOut(a, facts);
    summary.queued += 1;
  }

  /**
   * Write the push rows for every current recipient, then record how many the announcement has.
   * Safe to run twice: each recipient's row has a dedupe key made from the announcement id, so a
   * second run adds only the rows the first did not write. Returns the rows this run added.
   */
  private async fanOut(
    a: { id: string; organizationId: string },
    facts: EventFacts,
  ): Promise<number> {
    const payload = {
      announcementId: a.id,
      eventId: facts.id,
      eventSlug: facts.slug,
      eventTitle: facts.title,
      organizerName: facts.orgName,
      startsAt: facts.nextStartsAt?.toISOString() ?? null,
      timeZone: facts.timeZone,
      url: this.eventUrl(facts.slug),
      source: 'push',
    };
    let written = 0;
    let after = '';
    for (let i = 0; i < 1000; i++) {
      const page = await this.prisma.$queryRaw<{ userId: string; locale: string | null }[]>(
        followerPushPageSql(a.organizationId, after, PAGE),
      );
      if (page.length === 0) break;
      written += await this.notifications.fanOutFollowerPush({ recipients: page, payload });
      after = page[page.length - 1].userId;
      if (page.length < PAGE) break;
    }
    await this.prisma.organizerAnnouncement.update({
      where: { id: a.id },
      data: { queuedCount: await this.pushRows(a.id) },
    });
    return written;
  }

  /** The storefront event page, tagged so a booking from a browser push counts as `push`. */
  private eventUrl(slug: string): string | null {
    try {
      const url = redirectUrl(this.config, {
        site: 'customer',
        path: `/events/${slug}`,
        purpose: 'follower push',
      });
      return withShareSource(url, 'push');
    } catch {
      return null;
    }
  }
}
