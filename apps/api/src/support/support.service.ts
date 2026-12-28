import { createHash } from 'node:crypto';
import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { FeedbackKind } from '@eticketsgo/shared-types';
import type {
  ListFeedbackInput,
  SubmitFeedbackInput,
  UpdateFeedbackInput,
} from '@eticketsgo/validation';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { audited } from '../audit/audited';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import { organizationIdsInCountry } from '../admin/country-filter';
import { allOf, dayRangeWhere, type ListFilters } from '../admin/list-filters';
import { SupportMailService } from './support-mail.service';
import { assignSupportReference, canonicalSupportReference } from './support-reference';

/** A support submission as surfaced to the admin triage inbox. */
export interface FeedbackRow {
  id: string;
  /** The readable reference the sender was given (ETG-SUP-2026-000142). */
  reference: string | null;
  kind: string;
  status: string;
  email: string | null;
  subject: string | null;
  message: string;
  rating: number | null;
  metadata: Record<string, unknown> | null;
  userId: string | null;
  user: { email: string; fullName: string } | null;
  /** Which organizer this is about, where it is about one. Server-derived, never client-stated. */
  organizationId: string | null;
  organizationName: string | null;
  /** The booking complained about, by its public reference where it has one. */
  bookingId: string | null;
  bookingReference: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** How long the same message from the same sender counts as a resend of the first one. */
export const RESUBMIT_WINDOW_MS = 10 * 60_000;

function paginate(page: number, pageSize: number, total: number) {
  return { page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
}

@Injectable()
export class SupportService {
  constructor(
    private readonly prisma: PrismaService,
    // Optional so a service built by hand in a unit test needs no audit double.
    @Optional() private readonly audit?: AuditService,
    // Optional for the same reason: without it a message is stored and mailed to nobody.
    @Optional() private readonly mail?: SupportMailService,
  ) {}

  /**
   * Persist a customer-success submission. Anonymous CONTACT submissions must
   * carry a reply-to email; signed-in callers have their id/email attached.
   */
  async submit(user: RequestUser | undefined, input: SubmitFeedbackInput) {
    const email = user?.email ?? input.email;
    if (input.kind === FeedbackKind.CONTACT && !email) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'An email address is required so we can reply.',
        HttpStatus.BAD_REQUEST,
        { fields: { email: ['An email address is required so we can reply.'] } },
      );
    }

    /*
      ── THE ORGANIZER IS DERIVED, NEVER DECLARED ──────────────────────────────────────
      A complaint names a booking; the platform looks up who sold it. Taking the organizer from
      the request would let anybody file complaints against a seller they never bought from, and
      the count an admin acts on - "six open complaints against this organizer" - would be
      something a stranger could inflate.

      An unknown booking id is not an error. Somebody mistyping a reference should still have
      their complaint recorded and read by a person; it is simply not attributed to a seller.
    */
    let organizationId: string | null = null;
    let bookingId: string | null = null;
    if (input.bookingId) {
      const booking = await this.prisma.booking.findUnique({
        where: { id: input.bookingId },
        select: { id: true, organizationId: true },
      });
      if (booking) {
        bookingId = booking.id;
        organizationId = booking.organizationId;
      }
    }

    /*
      An organizer writing about their own organization. The console's "Contact support" form
      names the organization it is sent from, so the admin inbox can file it under that
      organizer (the Organizer filter, the organizer's page). Same rule as above: the claim is
      CHECKED, never taken - it counts only when the signed-in sender is an active member of
      that organization. And only for a plain contact message: complaint counts stay derived
      from bookings alone.
    */
    const claimedOrg = input.metadata?.organizationId;
    if (
      !organizationId &&
      user &&
      input.kind === FeedbackKind.CONTACT &&
      typeof claimedOrg === 'string' &&
      claimedOrg.length > 0
    ) {
      const seat = await this.prisma.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId: claimedOrg, userId: user.id } },
        select: { status: true },
      });
      if (seat?.status === 'ACTIVE') organizationId = claimedOrg;
    }

    /*
      ── ONE MESSAGE, ONE ROW, ONE PAIR OF MAILS ───────────────────────────────────────
      A form submitted twice - a double click, a retry after a dropped response, a phone that
      resent on reconnect - used to store two rows, and now would also mail support twice and
      the sender twice. So the same sender sending the same words within a few minutes gets
      the FIRST submission back instead of a second one.

      Same words means the same kind, subject, message and booking from the same account or
      address. A genuinely new message differs in at least one of those. The check and the
      insert are serialised on a lock named after the message itself, so two copies arriving
      at the same moment cannot both see "nothing yet" and both insert.
    */
    const subject = input.subject ?? null;
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          input.kind,
          user?.id ?? null,
          email ?? null,
          subject,
          input.message,
          bookingId,
        ]),
      )
      .digest('hex');

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`support-submit:${fingerprint}`}))`;
      const repeat = await tx.feedback.findFirst({
        where: {
          kind: input.kind,
          userId: user?.id ?? null,
          email: email ?? null,
          subject,
          message: input.message,
          bookingId,
          createdAt: { gte: new Date(Date.now() - RESUBMIT_WINDOW_MS) },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, reference: true, status: true },
      });
      if (repeat) return repeat;

      /*
        The readable reference, taken in THIS transaction so the number and the row commit or
        roll back together. `createdAt` is set to the same instant, so the year in the
        reference is the year the row says it was created (UTC). See support-reference.ts.
      */
      const createdAt = new Date();
      const reference = await assignSupportReference(tx, createdAt);
      const created = await tx.feedback.create({
        data: {
          reference,
          createdAt,
          kind: input.kind,
          userId: user?.id ?? null,
          email: email ?? null,
          subject,
          message: input.message,
          rating: input.rating ?? null,
          metadata: input.metadata ?? undefined,
          organizationId,
          bookingId,
          status: 'OPEN',
        },
        select: { id: true, reference: true, status: true },
      });

      /*
        The mails are queued in this transaction, so the message and the mail about it commit
        together. Nothing here calls a mail provider: the worker sends, so a provider outage
        cannot turn into a failed form.
      */
      if (this.mail) {
        const [organization, booking] = await Promise.all([
          organizationId
            ? tx.organization.findUnique({
                where: { id: organizationId },
                select: { name: true },
              })
            : Promise.resolve(null),
          bookingId
            ? tx.booking.findUnique({ where: { id: bookingId }, select: { reference: true } })
            : Promise.resolve(null),
        ]);
        await this.mail.queue(tx, {
          feedbackId: created.id,
          reference: created.reference,
          kind: input.kind,
          replyTo: email ?? null,
          senderName: input.name?.trim() || user?.fullName?.trim() || null,
          accountEmail: user?.email ?? null,
          userId: user?.id ?? null,
          organizationName: organization?.name ?? null,
          bookingReference: booking?.reference ?? null,
          topic: subject,
          message: input.message,
          locale: input.locale ?? null,
        });
      }
      return created;
    });
  }

  /**
   * How many complaints are open against one organizer, and how many there have ever been.
   *
   * Read by the admin console beside the suspend and delete controls, because "should this seller
   * keep selling" is the decision those controls are for, and it cannot be made without this.
   */
  async complaintCounts(organizationId: string) {
    const [open, total] = await Promise.all([
      this.prisma.feedback.count({
        where: { organizationId, kind: FeedbackKind.COMPLAINT, status: { not: 'CLOSED' } },
      }),
      this.prisma.feedback.count({
        where: { organizationId, kind: FeedbackKind.COMPLAINT },
      }),
    ]);
    return { open, total };
  }

  /** Paged, filterable admin triage list. Searches subject/message/email. */
  async list(
    params: ListFeedbackInput & Omit<ListFilters, 'organizationId'>,
  ): Promise<{ data: FeedbackRow[]; meta: ReturnType<typeof paginate> }> {
    /*
      ── WHY THE MARKET AND THE EVENT ARE RESOLVED TO IDS FIRST ───────────────────────
      A submission keeps its organization and booking as bare columns with no foreign key, on
      purpose: the complaint must outlive both. That leaves Prisma no relation to filter through,
      so each is turned into the ids it means and the list filters on those.

      The market is where the organizer is REGISTERED, the same country the audit log groups by;
      a submission is not a sale and has no venue. So a contact message that names no organizer
      is in no market and is left out when one is chosen - the console says so beside the filter.

      The event is reached through the booking the submission names, and only that way: a
      general message with no booking cannot be "about" an event, however it is worded.
    */
    const [orgIdsInCountry, idsForEvent] = await Promise.all([
      organizationIdsInCountry(this.prisma, params.country),
      params.eventId
        ? this.prisma.$queryRaw<{ id: string }[]>`
            SELECT f.id FROM "Feedback" f
              JOIN "Booking" b ON b.id = f."bookingId"
             WHERE b."eventId" = ${params.eventId}`
        : Promise.resolve(null),
    ]);
    const created = dayRangeWhere(params.from, params.to);
    const where = {
      /*
        Exit feedback (why an account was deleted, why an event was cancelled) is stored as
        Feedback too, but it is not a support request: it shows only when its kind is chosen,
        and on the admin Feedback dashboard.
      */
      ...(params.kind
        ? { kind: params.kind }
        : { kind: { notIn: [FeedbackKind.ACCOUNT_DELETION, FeedbackKind.EVENT_CHANGE] } }),
      ...(params.status ? { status: params.status } : {}),
      ...(params.organizationId ? { organizationId: params.organizationId } : {}),
      ...(params.q
        ? {
            OR: [
              /*
                The reference the sender was given finds exactly that message: the readable one
                (ETG-SUP-2026-000142, in any case, with or without its dashes), and the database
                id that mails sent before readable references quoted and linked to (`?q=<id>`).
              */
              { id: params.q },
              {
                reference: {
                  equals: canonicalSupportReference(params.q) ?? params.q,
                  mode: 'insensitive' as const,
                },
              },
              { reference: { contains: params.q, mode: 'insensitive' as const } },
              { message: { contains: params.q, mode: 'insensitive' as const } },
              { subject: { contains: params.q, mode: 'insensitive' as const } },
              { email: { contains: params.q, mode: 'insensitive' as const } },
            ],
          }
        : {}),
      // In `AND` so the market cannot overwrite an explicit organizer: both name `organizationId`.
      AND: allOf(
        orgIdsInCountry ? { organizationId: { in: orgIdsInCountry } } : null,
        idsForEvent ? { id: { in: idsForEvent.map((r) => r.id) } } : null,
        created ? { createdAt: created } : null,
      ),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.feedback.count({ where }),
      this.prisma.feedback.findMany({
        where,
        skip: (params.page - 1) * params.pageSize,
        take: params.pageSize,
        orderBy: { createdAt: 'desc' },
        include: { user: { select: { email: true, fullName: true } } },
      }),
    ]);

    /*
      Named in a second query, because `organizationId` carries no foreign key on purpose - the
      complaint outlives the organization. A row whose organization is gone shows its id, which is
      the only name left, rather than disappearing from the inbox.
    */
    const orgIds = [...new Set(rows.map((r) => r.organizationId).filter((v): v is string => !!v))];
    const bookingIds = [...new Set(rows.map((r) => r.bookingId).filter((v): v is string => !!v))];
    const [orgs, bookings] = await Promise.all([
      orgIds.length
        ? this.prisma.organization.findMany({
            where: { id: { in: orgIds } },
            select: { id: true, name: true },
          })
        : Promise.resolve([]),
      bookingIds.length
        ? this.prisma.booking.findMany({
            where: { id: { in: bookingIds } },
            select: { id: true, reference: true },
          })
        : Promise.resolve([]),
    ]);
    const orgName = new Map(orgs.map((o) => [o.id, o.name]));
    const bookingRef = new Map(bookings.map((b) => [b.id, b.reference]));

    return {
      data: rows.map((r) => ({
        id: r.id,
        reference: r.reference,
        kind: r.kind,
        status: r.status,
        email: r.email,
        subject: r.subject,
        message: r.message,
        rating: r.rating,
        metadata: (r.metadata as Record<string, unknown> | null) ?? null,
        userId: r.userId,
        user: r.user ? { email: r.user.email, fullName: r.user.fullName } : null,
        organizationId: r.organizationId,
        organizationName: r.organizationId
          ? (orgName.get(r.organizationId) ?? 'Deleted organization')
          : null,
        bookingId: r.bookingId,
        bookingReference: r.bookingId ? (bookingRef.get(r.bookingId) ?? null) : null,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
      meta: paginate(params.page, params.pageSize, total),
    };
  }

  /** Admin: advance a submission's triage status. */
  async updateStatus(id: string, input: UpdateFeedbackInput, actorUserId: string | null = null) {
    const existing = await this.prisma.feedback.findUnique({
      where: { id },
      select: { id: true, status: true },
    });
    if (!existing) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Feedback not found.', HttpStatus.NOT_FOUND);
    }
    // Closing a complaint changes the open count that decides whether an organizer keeps selling,
    // so who did it, and from what, is on the record. Statuses only: no message text, no contact.
    return audited(
      this.audit,
      {
        actorUserId,
        action: 'SUPPORT_TICKET_STATUS_CHANGED',
        entityType: 'Feedback',
        entityId: id,
        metadata: { from: existing.status, to: input.status },
      },
      () =>
        this.prisma.feedback.update({
          where: { id },
          data: { status: input.status },
          select: { id: true, status: true },
        }),
    );
  }
}
