import { HttpStatus, Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import {
  AttendeeAssignmentStatus,
  NotificationType,
  TicketInviteKind,
  TicketInviteStatus,
  TicketStatus,
  showRefusesEntry,
} from '@eticketsgo/shared-types';
import type {
  AssignAttendeeInput,
  InviteAttendeeInput,
  TransferTicketInput,
} from '@eticketsgo/validation';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationService } from '../notifications/notification.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import {
  ACCEPTED_TRANSFERS,
  currentHolderUserId,
  isTransferred,
  type TicketHolderFacts,
} from '../tickets/ticket-holder';

const INVITE_TTL_DAYS = 7;

/** A ticket must be live (not checked-in/refunded/cancelled) to change hands. */
const ASSIGNABLE: string[] = [TicketStatus.ACTIVE];

/** Whether the ticket's show still goes ahead (see `assertShowGoesAhead`). */
const SHOW_FACTS = {
  status: true,
  event: { select: { title: true, status: true, cancelledAt: true } },
} as const;

/**
 * The attendee identity layer (ADR-031). Assigns tickets to people, sends
 * tokenised invitations/transfers, and rotates the QR nonce on every ownership
 * change so only one QR is ever valid. Reuses Ticket + Notification + Audit;
 * never touches booking, payment, inventory, or the QR signing algorithm.
 */
@Injectable()
export class AttendeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
  ) {}

  // ── token + nonce helpers ─────────────────────────────────────────────
  private hash(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }
  private newToken(): { raw: string; hash: string } {
    const raw = randomBytes(24).toString('base64url');
    return { raw, hash: this.hash(raw) };
  }
  private newNonce(): string {
    return randomBytes(8).toString('hex');
  }

  /**
   * Loads a ticket the caller may manage: its CURRENT holder.
   *
   * The holder is the buyer until a transfer is accepted and the transfer's recipient after it
   * (see `tickets/ticket-holder.ts`). This checked `booking.userId`, so a buyer who had given a
   * ticket away could still unassign it — rotating the QR out from under the recipient —
   * reassign it, or transfer it a second time.
   */
  private async loadManageableTicket(user: RequestUser, ticketId: string) {
    const ticket = await this.prisma.ticket.findUnique({
      where: { id: ticketId },
      include: {
        booking: { select: { userId: true, reference: true } },
        // For the invitation email, which names the event.
        // ...and whether its show still goes ahead.
        eventSession: { select: SHOW_FACTS },
        invites: ACCEPTED_TRANSFERS,
      },
    });
    if (!ticket)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Ticket not found.', HttpStatus.NOT_FOUND);
    if (currentHolderUserId(ticket) !== user.id) {
      const gaveItAway = isTransferred(ticket) && ticket.booking.userId === user.id;
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        gaveItAway
          ? 'This ticket has been transferred. Only its new holder can manage it.'
          : 'Only the booking owner can manage attendees.',
        HttpStatus.FORBIDDEN,
      );
    }
    return ticket;
  }

  /** The event a ticket is for, for the email that tells somebody about it. '' when unknown. */
  private async eventTitleOf(ticketId: string): Promise<string> {
    const row = await this.prisma.ticket.findUnique({
      where: { id: ticketId },
      select: { eventSession: { select: { event: { select: { title: true } } } } },
    });
    return row?.eventSession?.event?.title ?? '';
  }

  private assertAssignable(status: string) {
    if (!ASSIGNABLE.includes(status)) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `A ${status.toLowerCase()} ticket cannot be reassigned.`,
        HttpStatus.CONFLICT,
      );
    }
  }

  /*
    A ticket for a cancelled show (or a session of a cancelled event) stays ACTIVE until its refund
    runs, but nobody can get in with it. Handing it to someone else - assign, invite, transfer, or
    accepting a transfer - would only pass on a ticket that cannot be used. The apps hide these
    actions; this refuses them for older app versions and direct API calls. Same rule as the gate.
  */
  private assertShowGoesAhead(
    session: {
      status?: string | null;
      event?: { status?: string | null; cancelledAt?: Date | null } | null;
    } | null,
  ) {
    if (
      session &&
      showRefusesEntry({
        sessionStatus: session.status,
        eventStatus: session.event?.status,
        eventCancelledAt: session.event?.cancelledAt,
      })
    ) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This show was cancelled, so its ticket cannot be assigned or transferred.',
        HttpStatus.CONFLICT,
      );
    }
  }

  // ── direct assignment ─────────────────────────────────────────────────
  /** Owner fills in who holds a ticket (no invitation round-trip). */
  async assign(user: RequestUser, ticketId: string, dto: AssignAttendeeInput) {
    const ticket = await this.loadManageableTicket(user, ticketId);
    this.assertAssignable(ticket.status);
    this.assertShowGoesAhead(ticket.eventSession);

    // Link an existing account if the email matches one (enables their wallet).
    const account = await this.prisma.user.findUnique({
      where: { email: dto.email },
      select: { id: true },
    });

    const updated = await this.prisma.ticket.update({
      where: { id: ticketId },
      data: {
        holderName: dto.name,
        holderEmail: dto.email,
        attendeePhone: dto.phone ?? null,
        attendeeCountry: dto.country ?? null,
        attendeeCompany: dto.company ?? null,
        attendeeDesignation: dto.designation ?? null,
        attendeeStudentId: dto.studentId ?? null,
        attendeeMemberId: dto.memberId ?? null,
        attendeeCustomFields: dto.customFields ?? undefined,
        attendeeUserId: account?.id ?? null,
        assignmentStatus: AttendeeAssignmentStatus.ASSIGNED,
      },
    });
    await this.audit.record({
      actorUserId: user.id,
      organizationId: ticket.organizationId,
      action: 'ATTENDEE_ASSIGNED',
      entityType: 'Ticket',
      entityId: ticketId,
      metadata: { email: dto.email, linkedAccount: !!account },
    });
    return this.publicTicket(updated);
  }

  // ── invitation / transfer ─────────────────────────────────────────────
  async invite(user: RequestUser, ticketId: string, dto: InviteAttendeeInput) {
    return this.createInvite(user, ticketId, dto, TicketInviteKind.INVITE);
  }
  async transfer(user: RequestUser, ticketId: string, dto: TransferTicketInput) {
    return this.createInvite(user, ticketId, dto, TicketInviteKind.TRANSFER);
  }

  private async createInvite(
    user: RequestUser,
    ticketId: string,
    dto: InviteAttendeeInput,
    kind: TicketInviteKind,
  ) {
    const ticket = await this.loadManageableTicket(user, ticketId);
    this.assertAssignable(ticket.status);
    this.assertShowGoesAhead(ticket.eventSession);

    const { raw, hash } = this.newToken();
    const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000);

    const invite = await this.prisma.$transaction(async (tx) => {
      // Supersede any outstanding invite so only one claim link is ever live.
      await tx.ticketInvite.updateMany({
        where: { ticketId, status: TicketInviteStatus.PENDING },
        data: { status: TicketInviteStatus.REVOKED, resolvedAt: new Date() },
      });
      const created = await tx.ticketInvite.create({
        data: {
          ticketId,
          organizationId: ticket.organizationId,
          kind,
          email: dto.email,
          phone: dto.phone ?? null,
          tokenHash: hash,
          expiresAt,
          createdByUserId: user.id,
        },
      });
      await tx.ticket.update({
        where: { id: ticketId },
        data: {
          assignmentStatus: AttendeeAssignmentStatus.INVITED,
          holderName: dto.name ?? ticket.holderName,
          holderEmail: dto.email,
        },
      });
      return created;
    });

    await this.notifications.send({
      type: NotificationType.ATTENDEE_INVITED,
      toEmail: dto.email,
      payload: {
        ticketId,
        kind,
        token: raw,
        ref: ticket.booking.reference ?? ticketId,
        eventTitle: ticket.eventSession?.event?.title ?? '',
      },
    });
    await this.audit.record({
      actorUserId: user.id,
      organizationId: ticket.organizationId,
      action: kind === TicketInviteKind.TRANSFER ? 'TICKET_TRANSFER_INITIATED' : 'ATTENDEE_INVITED',
      entityType: 'Ticket',
      entityId: ticketId,
      metadata: { inviteId: invite.id, email: dto.email },
    });

    // The raw token is returned so the owner can copy/share the claim link.
    return { id: invite.id, ticketId, email: dto.email, kind, status: invite.status, token: raw };
  }

  /** Re-issues a fresh claim link for a pending invite (invalidates the old one). */
  async resend(user: RequestUser, inviteId: string) {
    const invite = await this.prisma.ticketInvite.findUnique({ where: { id: inviteId } });
    if (!invite || invite.status !== TicketInviteStatus.PENDING)
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'No pending invitation to resend.',
        HttpStatus.NOT_FOUND,
      );
    await this.loadManageableTicket(user, invite.ticketId);

    const { raw, hash } = this.newToken();
    await this.prisma.ticketInvite.update({
      where: { id: inviteId },
      data: { tokenHash: hash, expiresAt: new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000) },
    });
    await this.notifications.send({
      type: NotificationType.ATTENDEE_INVITED,
      toEmail: invite.email,
      payload: {
        ticketId: invite.ticketId,
        kind: invite.kind,
        token: raw,
        eventTitle: await this.eventTitleOf(invite.ticketId),
      },
    });
    await this.audit.record({
      actorUserId: user.id,
      organizationId: invite.organizationId,
      action: 'ATTENDEE_INVITE_RESENT',
      entityType: 'Ticket',
      entityId: invite.ticketId,
      metadata: { inviteId },
    });
    return { id: inviteId, email: invite.email, token: raw };
  }

  /** Validates a claim token, returns PENDING invite or throws (expiry/replay). */
  private async resolveInvite(rawToken: string) {
    const invite = await this.prisma.ticketInvite.findUnique({
      where: { tokenHash: this.hash(rawToken) },
    });
    if (!invite || invite.status !== TicketInviteStatus.PENDING) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'This invitation is no longer valid.',
        HttpStatus.NOT_FOUND,
      );
    }
    if (invite.expiresAt.getTime() <= Date.now()) {
      await this.prisma.ticketInvite.update({
        where: { id: invite.id },
        data: { status: TicketInviteStatus.EXPIRED, resolvedAt: new Date() },
      });
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This invitation has expired.',
        HttpStatus.CONFLICT,
      );
    }
    return invite;
  }

  /** Recipient accepts: relinks the ticket to their account and rotates the QR. */
  async accept(user: RequestUser, rawToken: string) {
    const invite = await this.resolveInvite(rawToken);
    // Security: only a TRANSFER-permission link may seize ownership. A VIEW/GUEST
    // share token can never be used to accept/transfer the ticket.
    if (invite.permission !== 'TRANSFER') {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'This link does not allow taking ownership.',
        HttpStatus.FORBIDDEN,
      );
    }
    const ticket = await this.prisma.ticket.findUnique({
      where: { id: invite.ticketId },
      include: { eventSession: { select: SHOW_FACTS } },
    });
    if (!ticket)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Ticket not found.', HttpStatus.NOT_FOUND);
    this.assertAssignable(ticket.status);
    this.assertShowGoesAhead(ticket.eventSession);

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.ticketInvite.update({
        where: { id: invite.id },
        data: {
          status: TicketInviteStatus.ACCEPTED,
          acceptedByUserId: user.id,
          resolvedAt: new Date(),
        },
      });
      /*
        A TRANSFER ends every other live link to the ticket.

        Links the previous holder created otherwise survive it — and a GUEST share renders the
        ticket's LIVE QR, which from the rotation below onward is the recipient's. The rotation
        would protect nothing while such a link stayed open. An attendee invite is not a
        transfer, so it leaves the holder's other links alone.
      */
      if (invite.kind === TicketInviteKind.TRANSFER) {
        await tx.ticketInvite.updateMany({
          where: {
            ticketId: ticket.id,
            status: TicketInviteStatus.PENDING,
            id: { not: invite.id },
          },
          data: { status: TicketInviteStatus.REVOKED, resolvedAt: new Date() },
        });
      }
      // Ownership changes → rotate the QR nonce so the previous QR is dead.
      return tx.ticket.update({
        where: { id: ticket.id },
        data: {
          attendeeUserId: user.id,
          holderName: user.fullName,
          holderEmail: user.email,
          assignmentStatus: AttendeeAssignmentStatus.ACCEPTED,
          nonce: this.newNonce(),
          qrVersion: { increment: 1 },
        },
      });
    });

    await this.audit.record({
      actorUserId: user.id,
      organizationId: ticket.organizationId,
      action:
        invite.kind === TicketInviteKind.TRANSFER ? 'TICKET_TRANSFERRED' : 'ATTENDEE_ACCEPTED',
      entityType: 'Ticket',
      entityId: ticket.id,
      metadata: { inviteId: invite.id, qrRotated: true },
    });
    // Notify the original owner.
    const owner = await this.prisma.booking.findFirst({
      where: { tickets: { some: { id: ticket.id } } },
      select: { userId: true, buyerEmail: true, event: { select: { title: true } } },
    });
    if (owner) {
      await this.notifications.send({
        type: NotificationType.ATTENDEE_ACCEPTED,
        userId: owner.userId,
        toEmail: owner.buyerEmail,
        payload: {
          ticketId: ticket.id,
          attendee: user.email,
          eventTitle: owner.event?.title ?? '',
        },
      });
    }
    return this.publicTicket(updated);
  }

  /** Recipient declines; the ticket returns to the owner as unassigned. */
  async decline(user: RequestUser, rawToken: string) {
    const invite = await this.resolveInvite(rawToken);
    await this.prisma.$transaction(async (tx) => {
      await tx.ticketInvite.update({
        where: { id: invite.id },
        data: {
          status: TicketInviteStatus.DECLINED,
          acceptedByUserId: user.id,
          resolvedAt: new Date(),
        },
      });
      await tx.ticket.update({
        where: { id: invite.ticketId },
        data: { assignmentStatus: AttendeeAssignmentStatus.UNASSIGNED },
      });
    });
    await this.audit.record({
      actorUserId: user.id,
      organizationId: invite.organizationId,
      action: 'ATTENDEE_DECLINED',
      entityType: 'Ticket',
      entityId: invite.ticketId,
      metadata: { inviteId: invite.id },
    });
    const owner = await this.prisma.booking.findFirst({
      where: { tickets: { some: { id: invite.ticketId } } },
      select: { userId: true, buyerEmail: true, event: { select: { title: true } } },
    });
    if (owner) {
      await this.notifications.send({
        type: NotificationType.ATTENDEE_DECLINED,
        userId: owner.userId,
        toEmail: owner.buyerEmail,
        payload: { ticketId: invite.ticketId, eventTitle: owner.event?.title ?? '' },
      });
    }
    return { ticketId: invite.ticketId, status: 'DECLINED' };
  }

  /** Owner clears the attendee; rotates the QR so any shared code is invalidated. */
  async unassign(user: RequestUser, ticketId: string) {
    const ticket = await this.loadManageableTicket(user, ticketId);
    this.assertAssignable(ticket.status);
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.ticketInvite.updateMany({
        where: { ticketId, status: TicketInviteStatus.PENDING },
        data: { status: TicketInviteStatus.REVOKED, resolvedAt: new Date() },
      });
      return tx.ticket.update({
        where: { id: ticketId },
        data: {
          assignmentStatus: AttendeeAssignmentStatus.UNASSIGNED,
          attendeeUserId: null,
          attendeePhone: null,
          attendeeCountry: null,
          attendeeCompany: null,
          attendeeDesignation: null,
          attendeeStudentId: null,
          attendeeMemberId: null,
          attendeeCustomFields: undefined,
          nonce: this.newNonce(),
          qrVersion: { increment: 1 },
        },
      });
    });
    await this.audit.record({
      actorUserId: user.id,
      organizationId: ticket.organizationId,
      action: 'ATTENDEE_UNASSIGNED',
      entityType: 'Ticket',
      entityId: ticketId,
      metadata: { qrRotated: true },
    });
    return this.publicTicket(updated);
  }

  // ── owner dashboard ───────────────────────────────────────────────────
  /** Per-booking attendee summary + counts (the buyer). */
  async summaryForBooking(user: RequestUser, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: { userId: true, reference: true },
    });
    if (!booking)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Booking not found.', HttpStatus.NOT_FOUND);
    if (booking.userId !== user.id) {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'You cannot view this booking.',
        HttpStatus.FORBIDDEN,
      );
    }
    const tickets = await this.prisma.ticket.findMany({
      where: { bookingId },
      orderBy: [{ createdAt: 'asc' }, { serial: 'asc' }],
      include: {
        ticketType: { select: { name: true } },
        invites: {
          where: { status: TicketInviteStatus.PENDING },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { id: true, email: true, kind: true, expiresAt: true },
        },
      },
    });

    /*
      Tickets the buyer has since TRANSFERRED are still counted and listed — they are part of the
      booking — but who their new holder assigns them to, and the invites that holder sends, are
      the new holder's business and nobody else's. Without this the buyer's dashboard went on
      showing the recipient's friends' names and email addresses.

      A separate query because `invites` above is already the pending-invite relation.
    */
    const transfers = tickets.length
      ? await this.prisma.ticketInvite.findMany({
          where: { ticketId: { in: tickets.map((t) => t.id) }, ...ACCEPTED_TRANSFERS.where },
          orderBy: ACCEPTED_TRANSFERS.orderBy,
          select: { ticketId: true, acceptedByUserId: true },
        })
      : [];
    const holderFacts = (ticketId: string): TicketHolderFacts => ({
      booking: { userId: booking.userId },
      invites: transfers.filter((tr) => tr.ticketId === ticketId),
    });

    const counts = {
      total: tickets.length,
      unassigned: 0,
      assigned: 0,
      invited: 0,
      accepted: 0,
      declined: 0,
      checkedIn: 0,
    };
    for (const t of tickets) {
      if (t.status === TicketStatus.CHECKED_IN) counts.checkedIn++;
      switch (t.assignmentStatus) {
        case AttendeeAssignmentStatus.UNASSIGNED:
          counts.unassigned++;
          break;
        case AttendeeAssignmentStatus.ASSIGNED:
          counts.assigned++;
          break;
        case AttendeeAssignmentStatus.INVITED:
          counts.invited++;
          break;
        case AttendeeAssignmentStatus.ACCEPTED:
          counts.accepted++;
          break;
        case AttendeeAssignmentStatus.DECLINED:
          counts.declined++;
          break;
      }
    }

    return {
      bookingId,
      reference: booking.reference,
      counts,
      tickets: tickets.map((t) => {
        const facts = holderFacts(t.id);
        const transferred = isTransferred(facts);
        // The holder (a buyer the ticket came back to) still sees it all.
        const hidden = transferred && currentHolderUserId(facts) !== user.id;
        return {
          id: t.id,
          serial: t.serial,
          seatLabel: t.seatLabel,
          ticketType: t.ticketType.name,
          status: t.status,
          assignmentStatus: t.assignmentStatus,
          attendeeName: hidden ? null : t.holderName,
          attendeeEmail: hidden ? null : t.holderEmail,
          pendingInvite: hidden ? null : (t.invites[0] ?? null),
          transferred,
        };
      }),
    };
  }

  private publicTicket(t: {
    id: string;
    serial: string;
    status: string;
    assignmentStatus: string;
    holderName: string | null;
    holderEmail: string | null;
    seatLabel: string | null;
  }) {
    return {
      id: t.id,
      serial: t.serial,
      status: t.status,
      assignmentStatus: t.assignmentStatus,
      attendeeName: t.holderName,
      attendeeEmail: t.holderEmail,
      seatLabel: t.seatLabel,
    };
  }
}
