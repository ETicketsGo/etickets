import type { BookingStatus as PrismaBookingStatus } from '@prisma/client';
import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CheckInResult,
  NotificationType,
  Role,
  TicketStatus,
  SessionStatus,
  eventWasCancelled,
  showRefusesEntry,
} from '@eticketsgo/shared-types';
import {
  SHOW_ZONE_SCREEN_SELECT,
  showTimezone,
  type ShowZoneScreen,
  type ShowZoneVenue,
} from '../spaces/space-owner';
import { PrismaService } from '../prisma/prisma.service';
import { QrService } from '../tickets/qr.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { AuditService } from '../audit/audit.service';
import { NotificationService } from '../notifications/notification.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import { MetricsService } from '../metrics/metrics.service';
import { bookingAdmits } from './booking-admission';
import { GATE_EVENT_STATUSES, gateGraceHours, gatePhase, gateWindow } from './gate-window';

const STAFF_ROLES = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER, Role.CHECKIN_STAFF];

export interface CheckInOutcome {
  result: CheckInResult;
  message: string;
  ticket?: {
    id: string;
    serial: string;
    holderName: string | null;
    ticketType: string;
    status: string;
    // Identity/context so gate staff always see the latest attendee + booking.
    reference: string | null;
    seatLabel: string | null;
  };
}

@Injectable()
export class CheckinsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly qr: QrService,
    private readonly access: OrgAccessService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
    private readonly metrics: MetricsService,
    // On the end and optional, so hand-built test harnesses keep compiling; the app always has it.
    @Optional() private readonly config?: ConfigService,
  ) {}

  /**
   * Validates a scanned QR token and checks the holder in. Returns a clear
   * outcome for every state: success, duplicate, invalid, cancelled, wrong-session.
   */
  async scan(
    staff: RequestUser,
    token: string,
    opts: { expectedSessionId?: string; expectedEventId?: string; deviceInfo?: string },
  ): Promise<CheckInOutcome> {
    let payload;
    try {
      payload = this.qr.verify(token);
    } catch {
      return this.withScanMetric({
        result: CheckInResult.INVALID,
        message: 'Invalid or unverifiable ticket code.',
      });
    }

    const ticket = await this.prisma.ticket.findUnique({
      where: { id: payload.ticketId },
      include: {
        ticketType: { select: { name: true } },
        booking: { select: { reference: true, status: true } },
      },
    });
    // A rotated nonce (attendee transfer/unassign) invalidates the old QR here.
    if (!ticket || ticket.nonce !== payload.nonce) {
      return this.withScanMetric({ result: CheckInResult.INVALID, message: 'Ticket not found.' });
    }

    // Staff must belong to the ticket's organization.
    await this.access.assertMember(staff, ticket.organizationId, STAFF_ROLES);

    return this.admit(ticket, staff, { ...opts, method: 'SCAN' });
  }

  /**
   * Everything that decides whether an identified ticket may be admitted.
   *
   * ── WHY THIS IS SHARED ─────────────────────────────────────────────────────────────
   * A scan and a visual check differ only in HOW the ticket was found. Whether it may be
   * admitted — cancelled, refunded, wrong session, already used, admitted by another cinema's
   * system — is the same question with the same answer, and two implementations of it is how
   * one quietly starts admitting something the other refuses.
   *
   * `method` is carried through to the log rather than changing any decision here. The rules
   * do not care how the ticket was identified; the RECORD does.
   */
  private async admit(
    ticket: {
      id: string;
      serial: string;
      holderName: string | null;
      holderEmail: string | null;
      status: string;
      seatLabel: string | null;
      nonce: string;
      eventSessionId: string;
      organizationId: string;
      vendorBarcode: string | null;
      vendorName: string | null;
      ticketType: { name: string };
      booking: { reference: string | null; status: string };
    },
    staff: RequestUser,
    opts: {
      expectedSessionId?: string;
      expectedEventId?: string;
      deviceInfo?: string;
      method: 'SCAN' | 'VISUAL';
    },
  ): Promise<CheckInOutcome> {
    const scanned = opts.method === 'SCAN';
    /** A scan metric is only meaningful for a scan; a visual admission was never scanned. */
    const done = (o: CheckInOutcome) => (scanned ? this.withScanMetric(o) : o);
    const summary = {
      id: ticket.id,
      serial: ticket.serial,
      holderName: ticket.holderName,
      ticketType: ticket.ticketType.name,
      status: ticket.status,
      reference: ticket.booking.reference,
      seatLabel: ticket.seatLabel,
    };

    /*
      Where the ticket is for, and whether that still stands. Read here, once, for both a scan
      and a visual admission.

      - Another EVENT's ticket used to be admitted from this event's page whenever the session
        filter was left on "Any session": the only check was the organization.
      - A ticket on a CANCELLED session stayed ACTIVE (until its refund completed, or its free
        cancellation ran) and was admitted.
      - A ticket whose booking was cancelled, refunded or expired is not entry.
    */
    const context = await this.prisma.ticket.findUnique({
      where: { id: ticket.id },
      select: {
        booking: { select: { status: true, currency: true } },
        eventSession: {
          select: {
            status: true,
            eventId: true,
            event: {
              select: {
                title: true,
                status: true,
                cancelledAt: true,
                venue: { select: { country: true } },
              },
            },
          },
        },
      },
    });
    if (opts.expectedEventId && context?.eventSession?.eventId !== opts.expectedEventId) {
      await this.log(
        ticket.id,
        ticket.eventSessionId,
        CheckInResult.WRONG_SESSION,
        staff.id,
        opts.deviceInfo,
        opts.method,
      );
      return done({
        result: CheckInResult.WRONG_SESSION,
        message: 'This ticket is for a different event.',
        ticket: summary,
      });
    }
    const deadBooking = ['CANCELLED', 'REFUNDED', 'EXPIRED'];
    /*
      A cancelled EVENT refuses entry too. Cancelling an event cancels only the dates still to
      come, so a date already running at that moment kept its SCHEDULED status and admitted.
    */
    const eventCancelled = eventWasCancelled(context?.eventSession?.event);
    const showOff = showRefusesEntry({
      sessionStatus: context?.eventSession?.status,
      eventStatus: context?.eventSession?.event?.status,
      eventCancelledAt: context?.eventSession?.event?.cancelledAt,
    });
    if (showOff || (context?.booking && deadBooking.includes(context.booking.status))) {
      await this.log(
        ticket.id,
        ticket.eventSessionId,
        CheckInResult.CANCELLED,
        staff.id,
        opts.deviceInfo,
        opts.method,
      );
      return done({
        result: CheckInResult.CANCELLED,
        message:
          context?.eventSession?.status === 'CANCELLED'
            ? 'This session was cancelled. The ticket cannot be used.'
            : eventCancelled
              ? 'This event was cancelled. The ticket cannot be used.'
              : `This booking is ${context!.booking!.status.toLowerCase()}. The ticket cannot be used.`,
        ticket: summary,
      });
    }

    if (opts.expectedSessionId && opts.expectedSessionId !== ticket.eventSessionId) {
      await this.log(
        ticket.id,
        ticket.eventSessionId,
        CheckInResult.WRONG_SESSION,
        staff.id,
        opts.deviceInfo,
        opts.method,
      );
      return done({
        result: CheckInResult.WRONG_SESSION,
        message: 'This ticket is for a different session.',
        ticket: summary,
      });
    }

    const deadStatuses: TicketStatus[] = [
      TicketStatus.CANCELLED,
      TicketStatus.REFUNDED,
      TicketStatus.VOID,
    ];
    if (deadStatuses.includes(ticket.status as TicketStatus)) {
      await this.log(
        ticket.id,
        ticket.eventSessionId,
        CheckInResult.CANCELLED,
        staff.id,
        opts.deviceInfo,
        opts.method,
      );
      return done({
        result: CheckInResult.CANCELLED,
        message: `Ticket is ${ticket.status.toLowerCase()}.`,
        ticket: summary,
      });
    }

    // The ticket may still say ACTIVE when its booking was refunded or never paid for (a
    // provider-dashboard refund, an expired hold): the booking decides. See booking-admission.ts.
    if (!bookingAdmits(ticket.booking.status)) {
      await this.log(
        ticket.id,
        ticket.eventSessionId,
        CheckInResult.CANCELLED,
        staff.id,
        opts.deviceInfo,
        opts.method,
      );
      return done({
        result: CheckInResult.CANCELLED,
        message: `Booking is ${ticket.booking.status.toLowerCase().replace(/_/g, ' ')}.`,
        ticket: summary,
      });
    }

    /*
      A seat sourced from another cinema's system is admitted by THAT system. Their scanner
      does not know our QR and ours cannot open their door, so marking the ticket used here
      would tell the customer they were checked in while the gate still refuses them — and
      would leave our records claiming an admission that never happened.

      Reported as EXTERNAL rather than INVALID because it is a genuine, paid ticket. The
      check-in log is a record people read; calling this invalid would be false in it.

      Checked AFTER cancelled/refunded on purpose. A refunded external ticket should read as
      refunded — that is the actionable fact for whoever is holding it. "Scanned elsewhere"
      would send them to another gate that will also refuse them, with less to go on.
    */
    if (ticket.vendorBarcode) {
      await this.log(
        ticket.id,
        ticket.eventSessionId,
        CheckInResult.EXTERNAL,
        staff.id,
        opts.deviceInfo,
        opts.method,
      );
      return done({
        result: CheckInResult.EXTERNAL,
        message: ticket.vendorName
          ? `Scanned at the venue by ${ticket.vendorName}. This ticket is not checked in here.`
          : 'This seat is admitted by the venue’s own system, not here.',
        ticket: summary,
      });
    }

    // Atomic transition ACTIVE -> CHECKED_IN prevents duplicate check-in races.
    const updated = await this.prisma.ticket.updateMany({
      where: { id: ticket.id, status: TicketStatus.ACTIVE },
      data: { status: TicketStatus.CHECKED_IN },
    });
    if (updated.count === 0) {
      await this.log(
        ticket.id,
        ticket.eventSessionId,
        CheckInResult.DUPLICATE,
        staff.id,
        opts.deviceInfo,
        opts.method,
      );
      return done({
        result: CheckInResult.DUPLICATE,
        message: 'Ticket has already been checked in.',
        ticket: { ...summary, status: TicketStatus.CHECKED_IN },
      });
    }

    await this.log(
      ticket.id,
      ticket.eventSessionId,
      CheckInResult.SUCCESS,
      staff.id,
      opts.deviceInfo,
      opts.method,
    );
    await this.audit.record({
      actorUserId: staff.id,
      organizationId: ticket.organizationId,
      /*
        Distinct actions, because an auditor reading this needs to know which happened. A
        scanned admission carries proof the holder had our signed token; a visual one carries
        a staff member's judgement. Filing both under one name would flatten the difference in
        the exact record somebody would consult to find it.
      */
      action: scanned ? 'TICKET_CHECKED_IN' : 'TICKET_ADMITTED_VISUALLY',
      entityType: 'Ticket',
      entityId: ticket.id,
    });
    if (ticket.holderEmail) {
      await this.notifications.send({
        type: NotificationType.TICKET_CHECKED_IN,
        toEmail: ticket.holderEmail,
        /*
          Currency and country name the company in the email footer, as the booking email
          does. Without them this one email fell back to naming both companies.
        */
        payload: {
          ticketId: ticket.id,
          serial: ticket.serial,
          reference: ticket.booking.reference,
          eventTitle: context?.eventSession?.event.title,
          currency: context?.booking?.currency,
          country: context?.eventSession?.event.venue?.country,
        },
      });
    }
    this.metrics.recordCheckin();
    return done({
      result: CheckInResult.SUCCESS,
      message: scanned ? 'Checked in successfully.' : 'Admitted. Recorded as a visual check.',
      ticket: { ...summary, status: TicketStatus.CHECKED_IN },
    });
  }

  /**
   * Records the QR check-in scan metric (success vs failure) for every scan
   * outcome and returns it unchanged. Best-effort — MetricsService never throws.
   */
  private withScanMetric(outcome: CheckInOutcome): CheckInOutcome {
    this.metrics.recordQrCheckin(outcome.result === CheckInResult.SUCCESS);
    return outcome;
  }

  /**
   * The tickets for one session, so staff can find the one in front of them.
   *
   * ── WHY A SEARCH AND NOT A LIST ────────────────────────────────────────────────────
   * A busy screening is several hundred seats. Scrolling that on a phone at a door, under
   * time pressure, is how the wrong seat gets admitted — so the useful shape is "type what
   * you can see and get a handful back". Staff read a seat number, a name, or a booking
   * reference off the ticket; all three are searchable.
   *
   * Capped rather than paginated: if a query returns more than this, the answer is a better
   * query, not more scrolling. An empty query returns the first page so the door can see what
   * a quiet screening looks like without typing anything.
   */
  /**
   * The shows this person can check people in for: from 24 hours before each starts until its
   * end plus a grace period (`CHECKIN_GATE_GRACE_HOURS`, default 6). See `gate-window.ts` -
   * this decides what is LISTED and never when a ticket may be scanned.
   *
   * ── WHY THE GATE NEEDS ITS OWN LIST ────────────────────────────────────────────────
   * There was no org-wide list of what is running. Reaching the scanner meant opening the
   * events list, finding the right event among however many an organizer runs, and opening a
   * tab inside it - at a door, with a queue. The cinema schedule endpoint is cinema-scoped and
   * does not cover ordinary events, so it could not stand in.
   *
   * CHECKIN_STAFF may read it - that is the whole point - so it carries NO money and no
   * counts. A gate list is not a sales report.
   */
  async gateSessions(user: RequestUser, organizationId: string) {
    await this.access.assertMember(user, organizationId, STAFF_ROLES);
    const now = new Date();
    const { startsBefore, endsAfter } = gateWindow(
      now,
      gateGraceHours(this.config?.get<string>('CHECKIN_GATE_GRACE_HOURS')),
    );

    const sessions = await this.prisma.eventSession.findMany({
      where: {
        // Only events with valid tickets to admit: never a draft, one under review, a
        // cancelled or an archived event (see GATE_EVENT_STATUSES).
        event: { organizationId, status: { in: [...GATE_EVENT_STATUSES] } },
        status: { not: SessionStatus.CANCELLED },
        startsAt: { lte: startsBefore },
        // Its end, or its start where a bad end sits before it, inside the grace.
        OR: [{ endsAt: { gte: endsAfter } }, { startsAt: { gte: endsAfter } }],
      },
      select: {
        id: true,
        startsAt: true,
        endsAt: true,
        screen: { select: SHOW_ZONE_SCREEN_SELECT },
        event: {
          select: { title: true, venue: { select: { name: true, timezone: true, country: true } } },
        },
      },
      orderBy: { startsAt: 'asc' },
      take: 100,
    });

    return sessions.map((s) => {
      const timeZone = showTimezone(s.screen, s.event.venue);
      /*
        Formatted HERE, in the VENUE's zone. A door worker reads the time on the wall, and a
        browser in another zone would print a time that disagrees with the clock behind them.
        The date is in it too, now that tomorrow's shows are listed beside tonight's.
      */
      const label = (d: Date, withDate: boolean) =>
        new Intl.DateTimeFormat('en-GB', {
          ...(withDate ? { weekday: 'short', day: 'numeric', month: 'short' } : {}),
          hour: '2-digit',
          minute: '2-digit',
          timeZone: timeZone ?? 'UTC',
          ...(timeZone ? {} : { timeZoneName: 'short' }),
        }).format(d);
      return {
        id: s.id,
        eventTitle: s.event.title,
        startsAt: s.startsAt.toISOString(),
        endsAt: s.endsAt?.toISOString() ?? null,
        venueName: s.event.venue?.name ?? null,
        timeZone,
        startsAtLabel: label(s.startsAt, true),
        endsAtLabel: s.endsAt ? label(s.endsAt, false) : null,
        phase: gatePhase(s, now),
      };
    });
  }

  async roster(staff: RequestUser, eventSessionId: string, q?: string) {
    const session = await this.prisma.eventSession.findUnique({
      where: { id: eventSessionId },
      select: { event: { select: { organizationId: true } } },
    });
    if (!session) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Session not found.', HttpStatus.NOT_FOUND);
    }
    await this.access.assertMember(staff, session.event.organizationId, STAFF_ROLES);

    const term = q?.trim();
    const tickets = await this.prisma.ticket.findMany({
      where: {
        eventSessionId,
        ...(term
          ? {
              OR: [
                { seatLabel: { equals: term, mode: 'insensitive' } },
                { seatLabel: { startsWith: term, mode: 'insensitive' } },
                { holderName: { contains: term, mode: 'insensitive' } },
                { serial: { contains: term, mode: 'insensitive' } },
                { booking: { reference: { contains: term, mode: 'insensitive' } } },
                { booking: { buyerName: { contains: term, mode: 'insensitive' } } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        bookingId: true,
        serial: true,
        status: true,
        seatLabel: true,
        holderName: true,
        vendorName: true,
        vendorBarcode: true,
        ticketType: { select: { name: true } },
        booking: { select: { reference: true, buyerName: true } },
      },
      orderBy: [{ seatLabel: 'asc' }, { serial: 'asc' }],
      take: 50,
    });

    return tickets.map((t) => ({
      id: t.id,
      // So the door can reprint the whole booking for somebody who arrived without a phone.
      bookingId: t.bookingId,
      serial: t.serial,
      status: t.status,
      seatLabel: t.seatLabel,
      ticketType: t.ticketType.name,
      // Whoever the door will be looking for: the named attendee if there is one, else the
      // person who bought it.
      name: t.holderName ?? t.booking.buyerName ?? null,
      reference: t.booking.reference,
      /* A seat another cinema admits. Surfaced so staff are not left wondering why the
         Admit button refuses it. */
      admittedElsewhereBy: t.vendorBarcode ? (t.vendorName ?? 'the venue') : null,
    }));
  }

  /**
   * Find a booking across the whole organization, for the box office.
   *
   * ── WHY THIS IS NOT THE PER-EVENT ORDER SEARCH ─────────────────────────────────────
   * `events.orders` searches ONE event, which is right for an organizer reviewing sales and
   * wrong for a counter. Somebody at a box office is holding a phone call about "a booking
   * under Srinivas, sometime tomorrow" — they do not know which event, and asking them to
   * pick one first is asking them to answer the question they rang up to ask.
   *
   * ── WHY IT REFUSES AN EMPTY QUERY ──────────────────────────────────────────────────
   * Listing every booking an organization has ever taken is not a search, it is an export —
   * and a counter terminal is the wrong place to be able to page through customer names and
   * emails. A search needs something to search for.
   */
  async findBookings(staff: RequestUser, organizationId: string, q: string) {
    await this.access.assertMember(staff, organizationId, STAFF_ROLES);

    const term = q.trim();
    if (term.length < 3) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Type at least three characters — a name, a booking reference, an email or a phone number.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const bookings = await this.prisma.booking.findMany({
      where: {
        organizationId,
        OR: [
          { reference: { contains: term, mode: 'insensitive' } },
          { buyerName: { contains: term, mode: 'insensitive' } },
          { buyerEmail: { contains: term, mode: 'insensitive' } },
        ],
      },
      select: {
        id: true,
        reference: true,
        status: true,
        buyerName: true,
        currency: true,
        totalMinor: true,
        createdAt: true,
        _count: { select: { tickets: true } },
        event: {
          select: { title: true, venue: { select: { timezone: true, country: true } } },
        },
        eventSession: {
          select: {
            startsAt: true,
            screen: {
              select: {
                name: true,
                venue: { select: { timezone: true, country: true } },
                cinema: { select: { name: true, timezone: true, country: true } },
              },
            },
          },
        },
      },
      // Soonest show first: a counter is almost always dealing with today or tomorrow.
      orderBy: { createdAt: 'desc' },
      take: 25,
    });

    return bookings.map((b) => ({
      id: b.id,
      reference: b.reference,
      status: b.status,
      buyerName: b.buyerName,
      /* No buyer email or phone. The counter needs to FIND the booking, not to read the
         customer's contact details off a shared screen — and they already have the customer
         in front of them or on the line. */
      ticketCount: b._count.tickets,
      eventTitle: b.event.title,
      startsAt: b.eventSession.startsAt,
      screenName: b.eventSession.screen?.name ?? null,
      cinemaName: b.eventSession.screen?.cinema?.name ?? null,
      timezone: bookingZone(b.event.venue, b.eventSession.screen),
      currency: b.currency,
      totalMinor: b.totalMinor,
    }));
  }

  /**
   * The organization's bookings, newest first, a page at a time - what "Bookings & attendees"
   * shows before anybody types.
   *
   * ── WHY THERE IS NOW A DEFAULT LIST ─────────────────────────────────────────────────────
   * The page was search-only: an organizer whose free booking had been emailed and checked in
   * opened it and saw "Search to see bookings", as if there were none. The concern behind
   * search-only (paging through customer contact details on a counter screen) is met another
   * way: rows carry no email and no phone, exactly like the search, and pages are capped.
   *
   * Bounded: keyset pagination on (createdAt, id) with at most 50 rows, served by the
   * (organizationId, createdAt) index. Abandoned holds (PENDING_PAYMENT, EXPIRED) are left
   * out unless asked for, or they would bury the bookings that happened.
   */
  async listRecentBookings(
    staff: RequestUser,
    organizationId: string,
    opts: {
      cursor?: string;
      limit?: number;
      eventId?: string;
      status?: string[];
      q?: string;
      from?: Date;
      to?: Date;
    } = {},
  ) {
    await this.access.assertMember(staff, organizationId, STAFF_ROLES);
    const limit = Math.min(Math.max(opts.limit ?? 25, 1), 50);
    const term = opts.q?.trim();
    const statuses = (
      opts.status?.length
        ? opts.status
        : ['CONFIRMED', 'PARTIALLY_REFUNDED', 'REFUNDED', 'CANCELLED', 'DISPUTED']
    ) as PrismaBookingStatus[];
    const rows = await this.prisma.booking.findMany({
      where: {
        organizationId,
        status: { in: statuses },
        ...(opts.eventId ? { eventId: opts.eventId } : {}),
        ...(opts.from || opts.to
          ? {
              createdAt: {
                ...(opts.from ? { gte: opts.from } : {}),
                ...(opts.to ? { lt: opts.to } : {}),
              },
            }
          : {}),
        ...(term
          ? {
              OR: [
                { reference: { contains: term, mode: 'insensitive' as const } },
                { buyerName: { contains: term, mode: 'insensitive' as const } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        reference: true,
        status: true,
        buyerName: true,
        currency: true,
        totalMinor: true,
        createdAt: true,
        eventId: true,
        _count: { select: { tickets: true } },
        tickets: { where: { status: TicketStatus.CHECKED_IN }, select: { id: true } },
        event: {
          select: { title: true, venue: { select: { timezone: true, country: true } } },
        },
        eventSession: {
          select: {
            startsAt: true,
            screen: {
              select: {
                name: true,
                venue: { select: { timezone: true, country: true } },
                cinema: { select: { name: true, timezone: true, country: true } },
              },
            },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return {
      data: page.map((b) => ({
        id: b.id,
        reference: b.reference,
        status: b.status,
        buyerName: b.buyerName,
        // No buyer email or phone, as in the search: see findBookings.
        ticketCount: b._count.tickets,
        checkedInCount: b.tickets.length,
        eventId: b.eventId,
        eventTitle: b.event.title,
        startsAt: b.eventSession.startsAt,
        screenName: b.eventSession.screen?.name ?? null,
        timezone: bookingZone(b.event.venue, b.eventSession.screen),
        currency: b.currency,
        totalMinor: b.totalMinor,
        createdAt: b.createdAt,
      })),
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    };
  }

  /** Authorized reversal of a check-in (organizer/admin only). */
  async reverse(user: RequestUser, ticketId: string) {
    const ticket = await this.prisma.ticket.findUnique({ where: { id: ticketId } });
    if (!ticket)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Ticket not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, ticket.organizationId, [
      Role.ORGANIZER_OWNER,
      Role.ORGANIZER_MANAGER,
    ]);

    if (ticket.status !== TicketStatus.CHECKED_IN) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Only a checked-in ticket can be reversed.',
        HttpStatus.CONFLICT,
      );
    }
    await this.prisma.$transaction([
      this.prisma.ticket.update({ where: { id: ticketId }, data: { status: TicketStatus.ACTIVE } }),
      this.prisma.checkIn.updateMany({
        where: { ticketId, result: CheckInResult.SUCCESS, reversed: false },
        data: { reversed: true, reversedByUserId: user.id, reversedAt: new Date() },
      }),
    ]);
    await this.audit.record({
      actorUserId: user.id,
      organizationId: ticket.organizationId,
      action: 'CHECKIN_REVERSED',
      entityType: 'Ticket',
      entityId: ticketId,
    });
    return { result: 'REVERSED', ticketId };
  }

  private log(
    ticketId: string,
    eventSessionId: string,
    result: CheckInResult,
    byUserId: string,
    deviceInfo?: string,
    method: 'SCAN' | 'VISUAL' = 'SCAN',
  ) {
    return this.prisma.checkIn.create({
      data: { ticketId, eventSessionId, result, byUserId, deviceInfo, method },
    });
  }

  /**
   * Admit a ticket a staff member has identified by eye rather than by scanner.
   *
   * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
   * Most Indian cinemas admit visually: somebody reads the ticket, finds the screen and the
   * seat, and waves the customer through. Nothing was recorded when they did, so occupancy
   * and reconciliation only ever counted the scans — and "how full was that show" had no
   * answer for the venues that make up most of the market.
   *
   * ── WHY IT IS NOT JUST scan() WITH A DIFFERENT INPUT ───────────────────────────────
   * It is the same rules and a different *identification*. Everything that decides whether a
   * ticket may be admitted — cancelled, refunded, wrong session, already used, admitted by
   * another cinema's system — is shared with the scan path below, deliberately, because two
   * implementations of "may this person come in" is how one of them quietly starts saying yes
   * to something the other refuses.
   *
   * What differs is the EVIDENCE, and that is recorded: `method: VISUAL`. A scan verifies a
   * signed token; this verifies that a person looked. Both admit a customer, and only one of
   * them is proof.
   */
  async admitVisually(
    staff: RequestUser,
    ticketId: string,
    opts: { expectedSessionId?: string; expectedEventId?: string; deviceInfo?: string } = {},
  ): Promise<CheckInOutcome> {
    const ticket = await this.prisma.ticket.findUnique({
      where: { id: ticketId },
      include: {
        ticketType: { select: { name: true } },
        booking: { select: { reference: true, status: true } },
      },
    });
    if (!ticket) {
      return { result: CheckInResult.INVALID, message: 'Ticket not found.' };
    }
    await this.access.assertMember(staff, ticket.organizationId, STAFF_ROLES);
    return this.admit(ticket, staff, { ...opts, method: 'VISUAL' });
  }
}

/**
 * The zone a booking's show runs in, so the counter reads the time the way the ticket prints it.
 *
 * `showTimezone` owns the order (the venues first), the same one the ticket uses. It used to read
 * the CINEMA alone, so every show in a space that
 * is not a cinema screen - a lawn, a hall - came back with no zone and the console printed it in
 * the reader's own clock: a 7:00 pm Bengaluru concert read "6:30 am" in Denver.
 */
export function bookingZone(
  eventVenue: ShowZoneVenue | null | undefined,
  screen: ShowZoneScreen | null | undefined,
): string | null {
  return showTimezone(screen, eventVenue);
}
