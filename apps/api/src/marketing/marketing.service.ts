import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EventStatus, Role } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService, type AuditEntry } from '../audit/audit.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import { shapeShareRows, shareResultsQuery, type RawShareRow } from './share-results';
import {
  assertNotFilm,
  checkApprovedWindow,
  checkPreferredDates,
  checkRejectReason,
} from './featured-rules';

const MANAGERS = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER];
const DAY_MS = 24 * 3600_000;

const fail = (code: string, message: string, status: HttpStatus) =>
  new AppException(code, message, status);

/**
 * Marketing for one organizer: the overview numbers, results by tracked share link, and requests
 * for a featured spot on the storefront home. Aggregates only; nothing here names a buyer.
 */
@Injectable()
export class MarketingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    private readonly audit: AuditService,
  ) {}

  // ── Overview ──────────────────────────────────────────────────────────────────

  async overview(user: RequestUser, organizationId: string, now: Date = new Date()) {
    await this.access.assertMember(user, organizationId, MANAGERS);
    const since = new Date(now.getTime() - 30 * DAY_MS);
    const [activeCoupons, followers, campaignsSent] = await Promise.all([
      this.prisma.coupon.count({
        where: {
          organizationId,
          status: 'ACTIVE',
          AND: [
            { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
            { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
          ],
        },
      }),
      this.prisma.organizerFollow.count({ where: { organizationId } }),
      this.prisma.campaign.count({
        where: {
          organizationId,
          status: { in: ['COMPLETED', 'SENDING'] },
          startedAt: { gte: since },
        },
      }),
    ]);
    return { activeCoupons, followers, campaignsLast30Days: campaignsSent };
  }

  // ── Results by tracked share link ─────────────────────────────────────────────

  async shareResults(user: RequestUser, organizationId: string, eventId?: string) {
    await this.access.assertMember(user, organizationId, MANAGERS);
    if (eventId) await this.ownedEvent(organizationId, eventId);
    const raw = await this.prisma.$queryRaw<RawShareRow[]>(
      shareResultsQuery(organizationId, eventId),
    );
    return { rows: shapeShareRows(raw) };
  }

  private async ownedEvent(organizationId: string, eventId: string) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, organizationId },
      select: {
        id: true,
        title: true,
        status: true,
        experienceType: true,
        featuredFrom: true,
        featuredUntil: true,
      },
    });
    if (!event) throw fail(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    return event;
  }

  // ── Featured requests: the organizer's side ───────────────────────────────────

  async featuredForEvent(user: RequestUser, organizationId: string, eventId: string) {
    await this.access.assertMember(user, organizationId, MANAGERS);
    const event = await this.ownedEvent(organizationId, eventId);
    const requests = await this.prisma.featuredEventRequest.findMany({
      where: { organizationId, eventId },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });
    return {
      eventStatus: event.status,
      isFilm: event.experienceType === 'MOVIE',
      featuredFrom: event.featuredFrom,
      featuredUntil: event.featuredUntil,
      requests: requests.map(rowForOrganizer),
    };
  }

  async requestFeatured(
    user: RequestUser,
    organizationId: string,
    eventId: string,
    input: { preferredFrom?: Date | null; preferredUntil?: Date | null; note?: string | null },
  ) {
    await this.access.assertMember(user, organizationId, MANAGERS);
    const event = await this.ownedEvent(organizationId, eventId);
    assertNotFilm(event.experienceType);
    if (event.status !== EventStatus.PUBLISHED) {
      throw fail(
        ErrorCodes.VALIDATION_FAILED,
        'Only a published event can be featured.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const from = input.preferredFrom ?? null;
    const until = input.preferredUntil ?? null;
    checkPreferredDates(from, until);
    let created;
    try {
      created = await this.prisma.featuredEventRequest.create({
        data: {
          organizationId,
          eventId,
          openEventId: eventId,
          preferredFrom: from,
          preferredUntil: until,
          note: input.note?.trim() || null,
          requestedByUserId: user.id,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw fail(
          ErrorCodes.CONFLICT,
          'This event already has an open request. Withdraw it first to send a new one.',
          HttpStatus.CONFLICT,
        );
      }
      throw err;
    }
    await this.audit.record({
      actorUserId: user.id,
      organizationId,
      action: 'FEATURED_REQUESTED',
      entityType: 'FeaturedEventRequest',
      entityId: created.id,
      metadata: { eventId },
    });
    return rowForOrganizer(created);
  }

  async withdrawFeatured(
    user: RequestUser,
    organizationId: string,
    eventId: string,
    requestId: string,
  ) {
    await this.access.assertMember(user, organizationId, MANAGERS);
    const done = await this.prisma.featuredEventRequest.updateMany({
      where: { id: requestId, organizationId, eventId, status: 'PENDING' },
      data: { status: 'WITHDRAWN', openEventId: null, decidedAt: new Date() },
    });
    if (done.count === 0) {
      throw fail(
        ErrorCodes.NOT_FOUND,
        'There is no open request to withdraw.',
        HttpStatus.NOT_FOUND,
      );
    }
    await this.audit.record({
      actorUserId: user.id,
      organizationId,
      action: 'FEATURED_WITHDRAWN',
      entityType: 'FeaturedEventRequest',
      entityId: requestId,
      metadata: { eventId },
    });
    return { ok: true };
  }

  // ── Featured requests: the Super Admin queue ──────────────────────────────────

  /**
   * The role is read from the DATABASE, not the session: a Super Admin demoted a minute ago must
   * not decide on a token issued before (same rule as the other founder-only approvals).
   */
  private async assertSuperAdmin(userId: string) {
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { roles: true, status: true },
    });
    if (!u || u.status !== 'ACTIVE' || !u.roles.includes(Role.SUPER_ADMIN)) {
      throw fail(
        ErrorCodes.FORBIDDEN,
        'Only a Super Admin can decide featured requests.',
        HttpStatus.FORBIDDEN,
      );
    }
  }

  async adminList(
    admin: RequestUser,
    status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN' | 'ALL' = 'PENDING',
  ) {
    await this.assertSuperAdmin(admin.id);
    const rows = await this.prisma.featuredEventRequest.findMany({
      where: status === 'ALL' ? {} : { status },
      orderBy: { createdAt: status === 'PENDING' ? 'asc' : 'desc' },
      take: 100,
      include: {
        event: {
          select: {
            title: true,
            slug: true,
            status: true,
            featuredFrom: true,
            featuredUntil: true,
            organization: { select: { name: true } },
            venue: { select: { city: true, country: true } },
          },
        },
      },
    });
    return rows.map((r) => ({
      ...rowForOrganizer(r),
      eventTitle: r.event.title,
      eventSlug: r.event.slug,
      eventStatus: r.event.status,
      organizerName: r.event.organization.name,
      city: r.event.venue.city,
      country: r.event.venue.country,
    }));
  }

  async approve(
    admin: RequestUser,
    requestId: string,
    input: { from: Date; until: Date; note?: string | null },
  ) {
    await this.assertSuperAdmin(admin.id);
    checkApprovedWindow(input.from, input.until);
    let entry: AuditEntry | undefined;
    const result = await this.prisma.$transaction(async (tx) => {
      const req = await tx.featuredEventRequest.findUnique({
        where: { id: requestId },
        include: {
          event: {
            select: {
              status: true,
              experienceType: true,
              featuredFrom: true,
              featuredUntil: true,
            },
          },
        },
      });
      if (!req) throw fail(ErrorCodes.NOT_FOUND, 'Request not found.', HttpStatus.NOT_FOUND);
      assertNotFilm(req.event.experienceType);
      if (req.event.status !== EventStatus.PUBLISHED) {
        throw fail(
          ErrorCodes.VALIDATION_FAILED,
          'The event is no longer published, so it cannot be featured.',
          HttpStatus.BAD_REQUEST,
        );
      }
      // Only a PENDING request can be decided, and only once, even under two clicks.
      const claimed = await tx.featuredEventRequest.updateMany({
        where: { id: requestId, status: 'PENDING' },
        data: {
          status: 'APPROVED',
          openEventId: null,
          decidedByUserId: admin.id,
          decidedAt: new Date(),
          decisionReason: input.note?.trim() || null,
          approvedFrom: input.from,
          approvedUntil: input.until,
        },
      });
      if (claimed.count === 0) {
        throw fail(ErrorCodes.CONFLICT, 'This request was already decided.', HttpStatus.CONFLICT);
      }
      await tx.event.update({
        where: { id: req.eventId },
        data: { featuredFrom: input.from, featuredUntil: input.until },
      });
      entry = {
        actorUserId: admin.id,
        organizationId: req.organizationId,
        action: 'FEATURED_APPROVED',
        entityType: 'FeaturedEventRequest',
        entityId: requestId,
        metadata: {
          eventId: req.eventId,
          from: input.from.toISOString(),
          until: input.until.toISOString(),
          previousFrom: req.event.featuredFrom?.toISOString() ?? null,
          previousUntil: req.event.featuredUntil?.toISOString() ?? null,
        },
      };
      await this.audit.recordInTransaction(tx, entry);
      return { id: requestId, status: 'APPROVED' as const };
    });
    if (entry) this.audit.afterCommit(entry);
    return result;
  }

  /**
   * End an approved, still-running featured spot now. Same guards as approve: a Super Admin read
   * from the database, a fresh second factor (on the route), and the audit entry written in the
   * same transaction. Only an APPROVED request that has not ended and is not already over.
   */
  async endNow(admin: RequestUser, requestId: string, now: Date = new Date()) {
    await this.assertSuperAdmin(admin.id);
    let entry: AuditEntry | undefined;
    const result = await this.prisma.$transaction(async (tx) => {
      const req = await tx.featuredEventRequest.findUnique({ where: { id: requestId } });
      if (!req) throw fail(ErrorCodes.NOT_FOUND, 'Request not found.', HttpStatus.NOT_FOUND);
      if (req.status !== 'APPROVED' || !req.approvedUntil) {
        throw fail(
          ErrorCodes.VALIDATION_FAILED,
          'Only an approved featured spot can be ended.',
          HttpStatus.BAD_REQUEST,
        );
      }
      if (req.approvedFrom && req.approvedFrom.getTime() > now.getTime()) {
        throw fail(
          ErrorCodes.VALIDATION_FAILED,
          'This featured spot has not started yet, so it cannot be ended.',
          HttpStatus.BAD_REQUEST,
        );
      }
      if (req.endedAt || req.approvedUntil.getTime() <= now.getTime()) {
        throw fail(
          ErrorCodes.CONFLICT,
          'This featured spot has already ended.',
          HttpStatus.CONFLICT,
        );
      }
      // Claim it once, even under two clicks.
      const claimed = await tx.featuredEventRequest.updateMany({
        where: { id: requestId, status: 'APPROVED', endedAt: null, approvedUntil: { gt: now } },
        data: { endedAt: now, endedByUserId: admin.id },
      });
      if (claimed.count === 0) {
        throw fail(
          ErrorCodes.CONFLICT,
          'This featured spot has already ended.',
          HttpStatus.CONFLICT,
        );
      }
      const event = await tx.event.findUnique({
        where: { id: req.eventId },
        select: { featuredFrom: true, featuredUntil: true },
      });
      // Only this request's own window is ended. If a later approval has since given the event
      // other dates, those belong to that request: refuse, and the claim above rolls back.
      const ended = await tx.event.updateMany({
        where: {
          id: req.eventId,
          featuredFrom: req.approvedFrom,
          featuredUntil: req.approvedUntil,
        },
        data: { featuredUntil: now },
      });
      if (ended.count === 0) {
        throw fail(
          ErrorCodes.CONFLICT,
          "The event's featured dates have changed since this spot was approved. Reload the page.",
          HttpStatus.CONFLICT,
        );
      }
      entry = {
        actorUserId: admin.id,
        organizationId: req.organizationId,
        action: 'FEATURED_ENDED_EARLY',
        entityType: 'FeaturedEventRequest',
        entityId: requestId,
        metadata: {
          eventId: req.eventId,
          endedAt: now.toISOString(),
          previousUntil: event?.featuredUntil?.toISOString() ?? null,
        },
      };
      await this.audit.recordInTransaction(tx, entry);
      return { id: requestId, status: 'APPROVED' as const, endedAt: now };
    });
    if (entry) this.audit.afterCommit(entry);
    return result;
  }

  async reject(admin: RequestUser, requestId: string, reason: string) {
    await this.assertSuperAdmin(admin.id);
    const why = checkRejectReason(reason);
    let entry: AuditEntry | undefined;
    const result = await this.prisma.$transaction(async (tx) => {
      const req = await tx.featuredEventRequest.findUnique({ where: { id: requestId } });
      if (!req) throw fail(ErrorCodes.NOT_FOUND, 'Request not found.', HttpStatus.NOT_FOUND);
      const claimed = await tx.featuredEventRequest.updateMany({
        where: { id: requestId, status: 'PENDING' },
        data: {
          status: 'REJECTED',
          openEventId: null,
          decidedByUserId: admin.id,
          decidedAt: new Date(),
          decisionReason: why,
        },
      });
      if (claimed.count === 0) {
        throw fail(ErrorCodes.CONFLICT, 'This request was already decided.', HttpStatus.CONFLICT);
      }
      entry = {
        actorUserId: admin.id,
        organizationId: req.organizationId,
        action: 'FEATURED_REJECTED',
        entityType: 'FeaturedEventRequest',
        entityId: requestId,
        metadata: { eventId: req.eventId, reason: why },
      };
      await this.audit.recordInTransaction(tx, entry);
      return { id: requestId, status: 'REJECTED' as const };
    });
    if (entry) this.audit.afterCommit(entry);
    return result;
  }
}

/** What the organizer (and the queue) may see of a request. No admin ids. */
function rowForOrganizer(r: {
  id: string;
  eventId: string;
  status: string;
  preferredFrom: Date | null;
  preferredUntil: Date | null;
  note: string | null;
  decisionReason: string | null;
  approvedFrom: Date | null;
  approvedUntil: Date | null;
  endedAt: Date | null;
  createdAt: Date;
  decidedAt: Date | null;
}) {
  return {
    id: r.id,
    eventId: r.eventId,
    status: r.status,
    preferredFrom: r.preferredFrom,
    preferredUntil: r.preferredUntil,
    note: r.note,
    decisionReason: r.decisionReason,
    approvedFrom: r.approvedFrom,
    approvedUntil: r.approvedUntil,
    endedAt: r.endedAt,
    createdAt: r.createdAt,
    decidedAt: r.decidedAt,
  };
}
