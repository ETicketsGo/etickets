import { HttpStatus, Injectable } from '@nestjs/common';
import { OrgAccessService } from '../tenancy/org-access.service';
import { AuditService } from '../audit/audit.service';
import {
  Role,
  TicketInviteKind,
  TicketInviteStatus,
  showCancellationScope,
} from '@eticketsgo/shared-types';
import { showTimezone } from '../spaces/space-owner';
import * as QRCode from 'qrcode';
import { BookingStatus, TicketStatus } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { QrService } from './qr.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import {
  ACCEPTED_TRANSFERS,
  currentHolderUserId,
  everHeldBy,
  isTransferred,
} from './ticket-holder';

/**
 * Shared relations loaded for every wallet/ticket read. Adds the booking-grouping
 * and seat/venue/screen context the customer ticket wallet needs, alongside the
 * existing event + ticket-type fields. Purely additive to the response shape.
 */
const TICKET_INCLUDE = {
  booking: { select: { reference: true, userId: true } },
  ticketType: { select: { name: true } },
  eventSession: {
    select: {
      startsAt: true,
      // When the session ends: lets a wallet keep a long or still-selling session current.
      endsAt: true,
      // Whether the show still stands: a cancelled show's ticket is shown, but not its code.
      status: true,
      screen: {
        select: {
          name: true,
          venue: { select: { timezone: true, country: true } },
          cinema: { select: { name: true, timezone: true, country: true } },
        },
      },
      event: {
        select: {
          title: true,
          slug: true,
          experienceType: true,
          status: true,
          cancelledAt: true,
          // ONLINE events carry a placeholder venue; see venueName below.
          attendanceMode: true,
          // The venue's zone is the fallback for every event that is not in a cinema.
          venue: { select: { name: true, city: true, timezone: true, country: true } },
        },
      },
    },
  },
  // Who holds the ticket now. Decides who is handed the QR; see `ticket-holder.ts`.
  invites: ACCEPTED_TRANSFERS,
};

const STAFF_ROLES = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER, Role.CHECKIN_STAFF];

@Injectable()
export class TicketsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly qr: QrService,
    private readonly access: OrgAccessService,
    private readonly audit: AuditService,
  ) {}

  /**
   * The customer's ticket wallet. Returns every ticket of the user's confirmed /
   * partially-refunded bookings — including checked-in, refunded, cancelled and
   * void tickets — so the UI can group by booking and render an accurate group
   * history (e.g. "1 refunded · 3 active") without hiding booking history. The
   * refund / check-in business logic that sets these statuses is untouched; this
   * is a read-only projection. Ordered newest booking first, then by seat/serial.
   */
  async wallet(user: RequestUser) {
    const tickets = await this.prisma.ticket.findMany({
      where: {
        booking: { status: { in: [BookingStatus.CONFIRMED, BookingStatus.PARTIALLY_REFUNDED] } },
        // The buyer sees their booking's tickets; an attendee also sees tickets
        // assigned to them (the identity layer — "My Experiences").
        OR: [
          { booking: { userId: user.id } },
          { attendeeUserId: user.id },
          /*
            Somebody a ticket was TRANSFERRED to keeps it in their wallet after assigning it
            onward to a friend, the same way a buyer keeps the tickets they assign. Being listed
            is history, not a credential: `decorate` decides who is handed the QR.
          */
          {
            invites: {
              some: {
                kind: TicketInviteKind.TRANSFER,
                status: TicketInviteStatus.ACCEPTED,
                acceptedByUserId: user.id,
              },
            },
          },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { serial: 'asc' }],
      include: TICKET_INCLUDE,
    });
    return Promise.all(tickets.map((t) => this.decorate(t, user.id)));
  }

  /**
   * Every ticket on one booking, for organizer staff to print at the counter.
   *
   * ── WHY THIS IS A SEPARATE METHOD AND NOT `wallet` WITH A FILTER ───────────────────
   * The wallet answers "what did I buy". This answers "what did THIS CUSTOMER buy", asked by
   * somebody who is not them. Same data, entirely different authorisation: membership of the
   * organization that sold it, not ownership of it. Folding the two together would put one
   * `if` between a stranger and somebody else's tickets.
   *
   * ── WHY IT IS AUDITED ──────────────────────────────────────────────────────────────
   * The rendered QR is a bearer credential — whoever holds it can be admitted. Staff printing
   * one for a customer at the counter is exactly what this is for, and printing one for
   * somebody who never asked is how a seat gets used by the wrong person. That difference is
   * invisible unless the act is recorded, so it is.
   *
   * ── WHY A TRANSFERRED TICKET PRINTS WITHOUT ITS QR ─────────────────────────────────
   * The booking's customer gave that ticket away. Printing its code for them at the counter
   * would hand the giver the recipient's credential — the exact defect the wallet had — through
   * a door with a person standing in it who has no way to know. The sheet still lists the
   * ticket and says it was transferred.
   */
  async ticketsForBookingAsStaff(staff: RequestUser, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: { id: true, organizationId: true, status: true, reference: true },
    });
    if (!booking) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Booking not found.', HttpStatus.NOT_FOUND);
    }
    await this.access.assertMember(staff, booking.organizationId, STAFF_ROLES);

    /*
      Only tickets that still admit somebody. A cancelled, refunded or void ticket came back
      here with a freshly signed QR, so the counter could print a valid-looking ticket for a
      show that had been cancelled - the cash booking on a cancelled event was the case found.
      Check-in refuses such a ticket, but paper in a buyer's hand says otherwise until the door.
    */
    const tickets = await this.prisma.ticket.findMany({
      where: {
        bookingId,
        status: { notIn: [TicketStatus.CANCELLED, TicketStatus.REFUNDED, TicketStatus.VOID] },
      },
      orderBy: [{ seatLabel: 'asc' }, { serial: 'asc' }],
      include: TICKET_INCLUDE,
    });

    await this.audit.record({
      actorUserId: staff.id,
      organizationId: booking.organizationId,
      action: 'BOOKING_TICKETS_PRINTED',
      entityType: 'Booking',
      entityId: booking.id,
      metadata: { reference: booking.reference, tickets: tickets.length },
    });

    /*
      `decorate` takes the viewing user so it can say whether they own the ticket. Staff own
      none of these, and saying so is correct — the printed sheet has no owner-only actions on
      it, and claiming otherwise would be a small lie in a payload people build UI from.
    */
    return Promise.all(tickets.map((t) => this.decorate(t, staff.id)));
  }

  /**
   * Every ticket on ONE booking that nobody owns, for the guest who paid for it.
   *
   * ── WHY THE "NO ACCOUNT" TEST IS IN THE QUERY ──────────────────────────────────────
   * This method takes a booking id and no viewer, because a guest is not one — their proof is a
   * checkout session or an emailed link, and it was verified before we got here. A method with
   * no viewer and no filter would be a way to read any booking's QR codes from anywhere it is
   * ever called. `booking: { userId: null }` makes that structurally impossible: an account
   * booking returns nothing here no matter who asks or how the caller was reached.
   *
   * The caller still owns authorisation. This owns the part a caller cannot get wrong.
   */
  async ticketsForGuestBooking(bookingId: string) {
    const tickets = await this.prisma.ticket.findMany({
      where: { bookingId, booking: { userId: null } },
      orderBy: [{ seatLabel: 'asc' }, { serial: 'asc' }],
      include: TICKET_INCLUDE,
    });
    return Promise.all(tickets.map((t) => this.decorate(t, null)));
  }

  async getForUser(user: RequestUser, id: string) {
    const ticket = await this.prisma.ticket.findUnique({
      where: { id },
      include: {
        ...TICKET_INCLUDE,
        booking: { select: { userId: true, reference: true } },
      },
    });
    if (!ticket)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Ticket not found.', HttpStatus.NOT_FOUND);
    // Platform staff are not on this list: they read a booking's tickets on /admin/bookings/:id.
    // The buyer, anybody it was transferred to, or the assigned attendee may VIEW a ticket.
    // Whether they are handed its QR is a separate question, answered in `decorate`.
    if (!everHeldBy(ticket, user.id) && ticket.attendeeUserId !== user.id) {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'You cannot view this ticket.',
        HttpStatus.FORBIDDEN,
      );
    }
    return this.decorate(ticket, user.id);
  }

  private async decorate(
    ticket: {
      id: string;
      bookingId: string;
      eventSessionId: string;
      nonce: string;
      qrVersion: number;
      serial: string;
      status: string;
      seatLabel: string | null;
      holderName: string | null;
      assignmentStatus: string;
      attendeeUserId: string | null;
      // Null on our own tickets; set when the seat came from another cinema's system.
      vendorBarcode?: string | null;
      vendorBarcodeFormat?: string | null;
      vendorName?: string | null;
      booking: { reference: string | null; userId: string | null };
      // Accepted transfers, newest first (ACCEPTED_TRANSFERS).
      invites?: { acceptedByUserId: string | null }[];
      ticketType: { name: string };
      eventSession: {
        startsAt: Date;
        endsAt?: Date | null;
        status?: string | null;
        screen: { name: string; cinema: { name: string; timezone: string | null } | null } | null;
        event: {
          title: string;
          slug: string;
          experienceType: string;
          status?: string | null;
          cancelledAt?: Date | null;
          attendanceMode?: string | null;
          venue: {
            name: string;
            city: string;
            timezone?: string | null;
            country?: string | null;
          } | null;
        };
      };
    },
    /**
     * The account reading this, or null for a guest booking — one nobody signed in to buy.
     *
     * Null is a viewer that matches NOBODY, which is the only safe reading of "there is no
     * account here". Compared directly it would not be: `attendeeUserId` is null on an
     * unassigned ticket and `currentHolderUserId` is null when a transfer's recipient was
     * never recorded, so `viewerUserId === ticket.attendeeUserId` would be two nulls agreeing
     * and would hand a transferred ticket's QR straight back to the guest who gave it away.
     */
    viewerUserId: string | null,
  ) {
    /** Whether an id on the ticket is this viewer. Never true for a guest. */
    const isViewer = (id: string | null) => viewerUserId !== null && id === viewerUserId;
    /*
      ── A TRANSFERRED TICKET'S CREDENTIAL BELONGS TO ITS NEW HOLDER ─────────────────
      Accepting a transfer rotated the QR, but this method re-signed the QR from the ticket's
      CURRENT nonce for every viewer who could see the ticket — so the buyer who had just given
      it away was handed the new code too, and whichever of the two reached the gate first got
      in. The rotation invalidated nothing that mattered.

      So once a ticket has been transferred, the credential goes only to its current holder and
      to the attendee it is assigned to. Everybody else who may still see the ticket — the
      buyer, a previous holder, staff printing the booking — sees that it
      exists and that it was transferred, and nothing that opens a gate. That includes a
      third-party barcode, which IS the gate credential for those tickets.

      A ticket that was never transferred is unchanged for every viewer — including a guest,
      who is the only holder such a ticket has.
    */
    const transferred = isTransferred(ticket);
    const holderUserId = currentHolderUserId(ticket);
    /*
      ── A CANCELLED SHOW'S TICKET OPENS NO GATE ─────────────────────────────────────
      Cancelling a show leaves its tickets ACTIVE until the refund runs, and the gate refuses
      them (checkins.service.ts). Handing out the code anyway put a valid-looking QR on the
      buyer's screen for a show that is not happening. The ticket is still listed, marked
      cancelled (`showCancellation`); only the credential is withheld, for every viewer.
    */
    const cancelledScope = showCancellationScope({
      session: ticket.eventSession,
      event: ticket.eventSession.event,
    });
    const mayPresent =
      !cancelledScope &&
      (!transferred || isViewer(holderUserId) || isViewer(ticket.attendeeUserId));

    const token = mayPresent
      ? this.qr.sign({
          ticketId: ticket.id,
          eventSessionId: ticket.eventSessionId,
          nonce: ticket.nonce,
          version: ticket.qrVersion,
        })
      : null;
    /*
      ── WHAT THE CUSTOMER PRESENTS AT THE DOOR ──────────────────────────────────────
      For a seat sourced from another cinema's system, that is THEIR barcode. Their scanner
      has never heard of ours, so rendering our QR gives the customer a code that will not
      open the gate — and they find out at the door, holding a ticket they paid for.

      Our signed token is still minted and still returned: it identifies the ticket to us,
      for support and reconciliation. It just stops being the thing on the screen.

      A non-QR symbology is not rendered here at all. Encoding CODE128 content into a QR
      produces a scannable image of the wrong shape — worse than no image, because it looks
      right. The client is told the format and the value and can render it properly.
    */
    const rendersAsQr = !ticket.vendorBarcode || (ticket.vendorBarcodeFormat ?? 'QR') === 'QR';
    const presented = mayPresent ? (ticket.vendorBarcode ?? token) : null;
    const qrDataUrl =
      presented && rendersAsQr
        ? await QRCode.toDataURL(presented, { margin: 1, width: 320 })
        : null;
    const { event, screen } = ticket.eventSession;
    return {
      id: ticket.id,
      serial: ticket.serial,
      status: ticket.status,
      holderName: ticket.holderName,
      ticketType: ticket.ticketType.name,
      event: { title: event.title, slug: event.slug },
      startsAt: ticket.eventSession.startsAt,
      /*
        ── WHEN THE SESSION ENDS ─────────────────────────────────────────────────────
        Clients guessed "over" as a fixed number of hours after the start. A session that
        sells while it is running (`sales-window.ts`) can run for a day, so a ticket bought at
        the door in hour thirteen landed straight in "past" and dropped out of the offline
        wallet. Additive and nullable: a client that predates it ignores it, and a client
        reading it falls back to its own rule when it is absent.
      */
      endsAt: ticket.eventSession.endsAt ?? null,
      // Set when the show (or the whole event) was cancelled: the ticket cannot be used.
      showCancellation: cancelledScope ? { scope: cancelledScope } : null,
      // Null when this viewer may see the ticket but not present it (see above).
      qrToken: token,
      qrDataUrl,
      // Null on our own tickets. Present means the gate is somebody else's.
      vendorBarcode: mayPresent ? (ticket.vendorBarcode ?? null) : null,
      vendorBarcodeFormat:
        mayPresent && ticket.vendorBarcode ? (ticket.vendorBarcodeFormat ?? 'QR') : null,
      vendorName: ticket.vendorName ?? null,
      // Additive fields for booking grouping + seat/screen context.
      bookingId: ticket.bookingId,
      // Prefer the real public reference; fall back to a derived short code for
      // legacy/pending bookings that predate reference assignment.
      bookingRef: ticket.booking.reference ?? ticket.bookingId.slice(-6).toUpperCase(),
      experienceType: event.experienceType,
      seatLabel: ticket.seatLabel,
      /*
        An ONLINE event's venue is the organizer's placeholder for the stream (a name and a
        city so discovery can list it). Printed on a ticket it is a place nobody should go,
        so it is not sent; the client says "Online" from attendanceMode.
      */
      venueName: event.attendanceMode === 'ONLINE' ? null : (event.venue?.name ?? null),
      attendanceMode: event.attendanceMode ?? 'IN_PERSON',
      screenName: screen?.name ?? null,
      cinemaName: screen?.cinema?.name ?? null,
      /*
        ── THE ZONE THE SHOW ACTUALLY STARTS IN ──────────────────────────────────────
        A ticket is checked by a person comparing the time printed on it to the time on the
        wall. The wallet rendered `startsAt` in the DEVICE's timezone, so a phone set to
        another zone — a traveller, a device with the wrong region, a customer buying from
        abroad for family at home — showed a time that was not when the show starts, on the
        one screen where being wrong sends somebody to the wrong screening.

        Sent so the client can render the venue's time and SAY which zone it is, rather than
        silently using its own. `showTimezone` owns the order (the venue first), the same one
        the booking confirmation and the emails use, so a ticket and its confirmation cannot
        disagree. It used to read the cinema first, and a US cinema left at the schema default
        printed its tickets in IST.
      */
      timezone: showTimezone(screen, event.venue),
      // Attendee identity (ADR-031): assignment lifecycle + whether the viewer is
      // the ticket's owner (vs an attendee this ticket was assigned to).
      assignmentStatus: ticket.assignmentStatus,
      attendeeName: ticket.holderName,
      // The CURRENT holder, which after a transfer is no longer the buyer. Clients key
      // owner-only actions (assign, transfer, share) off this, and the server now refuses
      // those actions to anybody else.
      ownedByViewer: isViewer(holderUserId),
      assignedToViewer: isViewer(ticket.attendeeUserId),
      transferred,
    };
  }
}
