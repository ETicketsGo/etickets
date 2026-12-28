import { TicketsService } from './tickets.service';
import { QrService } from './qr.service';
import { PrismaService } from '../prisma/prisma.service';
import type { RequestUser } from '../common/decorators';
import { organizerStatusFilters } from '../organizations/test-support/organizer-status-filter';

const USER: RequestUser = {
  id: 'user-1',
  email: 'buyer@eticketsgo.test',
  fullName: 'Buyer',
  roles: ['CUSTOMER'] as never,
};

function row(over: Record<string, unknown> = {}) {
  return {
    id: 'tk_1',
    bookingId: 'bk_abc123DEF',
    ticketTypeId: 'tt_1',
    eventSessionId: 'se_1',
    organizationId: 'org_1',
    serial: 'TKT-0001',
    nonce: 'nonce-1',
    qrVersion: 1,
    status: 'ACTIVE',
    seatId: null,
    seatLabel: null,
    holderName: 'Ada',
    assignmentStatus: 'ASSIGNED',
    attendeeUserId: 'user-1',
    booking: { reference: 'ETG-IND-2026-000042', userId: 'user-1' },
    ticketType: { name: 'VIP' },
    eventSession: {
      startsAt: new Date('2026-09-01T10:00:00.000Z'),
      screen: null,
      event: {
        title: 'DevConf India 2026',
        slug: 'devconf-india-2026',
        experienceType: 'EVENT',
        venue: { name: 'Hall A', city: 'Bengaluru' },
      },
    },
    ...over,
  };
}

function setup(rows: ReturnType<typeof row>[]) {
  const findMany = jest.fn().mockResolvedValue(rows);
  const prisma = { ticket: { findMany } } as unknown as PrismaService;
  const qr = { sign: jest.fn().mockReturnValue('signed-token') } as unknown as QrService;
  return { svc: new TicketsService(prisma, qr, {} as never, {} as never), findMany };
}

describe('TicketsService.wallet', () => {
  it('projects booking-grouping + seat/venue context onto each ticket', async () => {
    const { svc } = setup([row()]);
    const [t] = await svc.wallet(USER);
    expect(t.bookingId).toBe('bk_abc123DEF');
    // Prefers the real public reference when present.
    expect(t.bookingRef).toBe('ETG-IND-2026-000042');
    expect(t.experienceType).toBe('EVENT');
    expect(t.venueName).toBe('Hall A');
    // `qrDataUrl` became nullable when third-party barcodes arrived — a non-QR symbology
    // is not rendered server-side, because encoding CODE128 content into a QR produces a
    // scannable image of the wrong shape. Our own tickets always have one, so assert that
    // rather than assuming it away.
    expect(t.qrDataUrl).not.toBeNull();
    expect(t.qrDataUrl!.startsWith('data:image/png')).toBe(true);
  });

  it('sends no venue for an ONLINE event, only its mode, so no ticket prints a placeholder place', async () => {
    const base = row();
    const online = row({
      eventSession: {
        ...base.eventSession,
        event: {
          ...base.eventSession.event,
          attendanceMode: 'ONLINE',
          venue: { name: 'Webinar placeholder', city: 'Boise' },
        },
      },
    });
    const { svc, findMany } = setup([online, row()]);
    const [o, inPerson] = await svc.wallet(USER);
    expect(o.venueName).toBeNull();
    expect(o.attendanceMode).toBe('ONLINE');
    // An in-person ticket keeps its real venue.
    expect(inPerson.venueName).toBe('Hall A');
    expect(inPerson.attendanceMode).toBe('IN_PERSON');
    // And the mode is actually asked of the database.
    expect(JSON.stringify(findMany.mock.calls[0][0])).toContain('"attendanceMode":true');
  });

  it('falls back to a derived short code when no reference is set (legacy booking)', async () => {
    const { svc } = setup([row({ booking: { reference: null } })]);
    const [t] = await svc.wallet(USER);
    expect(t.bookingRef).toBe('123DEF'); // last 6 of bk_abc123DEF
  });

  it('surfaces movie screen + cinema + seat label', async () => {
    const { svc } = setup([
      row({
        seatLabel: 'A1',
        eventSession: {
          startsAt: new Date('2026-09-01T10:00:00.000Z'),
          screen: { name: 'Screen 2', cinema: { name: 'PVR Forum' } },
          event: {
            title: 'Skyfront Protocol',
            slug: 'skyfront-protocol',
            experienceType: 'MOVIE',
            venue: { name: 'PVR Forum', city: 'Bengaluru' },
          },
        },
      }),
    ]);
    const [t] = await svc.wallet(USER);
    expect(t.experienceType).toBe('MOVIE');
    expect(t.screenName).toBe('Screen 2');
    expect(t.cinemaName).toBe('PVR Forum');
    expect(t.seatLabel).toBe('A1');
  });

  it('includes non-active tickets (refunded/checked-in) so booking history is complete', async () => {
    const { svc, findMany } = setup([
      row({ id: 'a', serial: 'S-A', status: 'CHECKED_IN' }),
      row({ id: 'b', serial: 'S-B', status: 'REFUNDED' }),
    ]);
    const result = await svc.wallet(USER);
    expect(result.map((t) => t.status)).toEqual(['CHECKED_IN', 'REFUNDED']);

    // The query must not filter tickets by status (only the booking scope).
    const call = findMany.mock.calls[0][0];
    expect(call.where.status).toBeUndefined();
  });
});

/**
 * When the session ends.
 *
 * Clients guessed "over" as start + 12 h. A session that sells while it runs can be far longer,
 * so a ticket bought in hour thirteen dropped straight into "past". The wallet now sends the
 * session's own end, additively.
 */
describe('TicketsService — the session’s end', () => {
  it('sends endsAt alongside startsAt', async () => {
    const base = row();
    const { svc } = setup([
      row({
        eventSession: { ...base.eventSession, endsAt: new Date('2026-09-02T04:00:00.000Z') },
      }),
    ]);
    const [t] = await svc.wallet(USER);
    expect(t.startsAt).toEqual(new Date('2026-09-01T10:00:00.000Z'));
    expect(t.endsAt).toEqual(new Date('2026-09-02T04:00:00.000Z'));
  });

  it('sends null, not undefined, when the row carries no end', async () => {
    const { svc } = setup([row()]);
    const [t] = await svc.wallet(USER);
    expect(t).toHaveProperty('endsAt', null);
  });

  it('asks the database for the session’s end', async () => {
    const { svc, findMany } = setup([]);
    await svc.wallet(USER);
    expect(findMany.mock.calls[0][0].include.eventSession.select.endsAt).toBe(true);
  });
});

/**
 * The zone the printed time is read in, for events that are not in a cinema.
 *
 * `timezone` came only from the cinema, so every concert, conference and match sent null and
 * its ticket went back to the DEVICE's zone — the defect `ticket-timezone.spec.ts` describes,
 * still live for everything but films.
 */
describe('TicketsService — the ticket’s timezone', () => {
  const session = (screen: unknown, venueTimezone: string | null) => ({
    startsAt: new Date('2026-09-01T10:00:00.000Z'),
    screen,
    event: {
      title: 'DevConf',
      slug: 'devconf',
      experienceType: screen ? 'MOVIE' : 'EVENT',
      venue: { name: 'Hall A', city: 'Chicago', timezone: venueTimezone },
    },
  });

  it('falls back to the venue’s zone for an event with no cinema', async () => {
    const { svc } = setup([row({ eventSession: session(null, 'America/Chicago') })]);
    const [t] = await svc.wallet(USER);
    expect(t.timezone).toBe('America/Chicago');
  });

  /*
    T2: the ticket read the cinema first, and `Cinema.timezone` defaults to Asia/Kolkata, so a
    US cinema created without a zone printed IST on every ticket (QA "Move Hall", Boise).
  */
  it('prefers the venue’s zone over a cinema left at the default', async () => {
    const screen = {
      name: 'Screen 1',
      venue: { timezone: 'America/Boise', country: 'United States' },
      cinema: { name: 'Move Hall', timezone: 'Asia/Kolkata' },
    };
    const { svc } = setup([row({ eventSession: session(screen, 'America/Boise') })]);
    const [t] = await svc.wallet(USER);
    expect(t.timezone).toBe('America/Boise');
  });

  it('uses the cinema’s zone when no venue has one', async () => {
    const screen = { name: 'Screen 1', cinema: { name: 'PVR', timezone: 'America/Chicago' } };
    const { svc } = setup([row({ eventSession: session(screen, null) })]);
    const [t] = await svc.wallet(USER);
    expect(t.timezone).toBe('America/Chicago');
  });

  it('asks the database for the space’s venue zone', async () => {
    const { svc, findMany } = setup([]);
    await svc.wallet(USER);
    const screen = findMany.mock.calls[0][0].include.eventSession.select.screen.select;
    expect(screen.venue).toEqual({ select: { timezone: true, country: true } });
  });

  it('asks the database for the venue’s zone, so the fallback has something to read', async () => {
    const { svc, findMany } = setup([]);
    await svc.wallet(USER);
    const include = findMany.mock.calls[0][0].include;
    expect(include.eventSession.select.event.select.venue.select.timezone).toBe(true);
  });
});

/**
 * A transferred ticket belongs to its recipient.
 *
 * Accepting a transfer rotated the QR, and then the wallet re-signed the NEW QR for the buyer
 * who had just given the ticket away — so both of them held a code that opened the gate.
 */
describe('TicketsService — a transferred ticket', () => {
  const BUYER = USER; // user-1, the booking's userId in `row()`
  const RECIPIENT: RequestUser = { ...USER, id: 'user-2', email: 'rec@eticketsgo.test' };
  const STAFF: RequestUser = { ...USER, id: 'staff-9', roles: ['CHECKIN_STAFF'] as never };

  const transferred = (over: Record<string, unknown> = {}) =>
    row({
      attendeeUserId: 'user-2',
      assignmentStatus: 'ACCEPTED',
      invites: [{ acceptedByUserId: 'user-2' }],
      ...over,
    });

  it('is not presented to the buyer who gave it away', async () => {
    const { svc } = setup([transferred()]);
    const [t] = await svc.wallet(BUYER);
    expect(t.transferred).toBe(true);
    expect(t.qrToken).toBeNull();
    expect(t.qrDataUrl).toBeNull();
    expect(t.ownedByViewer).toBe(false);
  });

  it('withholds a third-party barcode as well, which is the gate credential for those', async () => {
    const { svc } = setup([
      transferred({ vendorBarcode: 'VENDOR-7788', vendorBarcodeFormat: 'CODE128' }),
    ]);
    const [t] = await svc.wallet(BUYER);
    expect(t.vendorBarcode).toBeNull();
    expect(JSON.stringify(t)).not.toContain('VENDOR-7788');
  });

  it('is presented to, and owned by, its new holder', async () => {
    const { svc } = setup([transferred()]);
    const [t] = await svc.wallet(RECIPIENT);
    expect(t.qrToken).toBe('signed-token');
    expect(t.qrDataUrl).not.toBeNull();
    expect(t.ownedByViewer).toBe(true);
  });

  it('is presented to somebody the new holder assigned it to, without making them its owner', async () => {
    const { svc } = setup([transferred({ attendeeUserId: 'friend-3' })]);
    const [t] = await svc.wallet({ ...USER, id: 'friend-3' });
    expect(t.qrToken).toBe('signed-token');
    expect(t.ownedByViewer).toBe(false);
  });

  it('stays viewable by the buyer as history, without its QR', async () => {
    const findUnique = jest.fn().mockResolvedValue(transferred());
    const svc = new TicketsService(
      { ticket: { findUnique } } as unknown as PrismaService,
      { sign: jest.fn().mockReturnValue('signed-token') } as unknown as QrService,
      {} as never,
      {} as never,
    );
    const t = await svc.getForUser(BUYER, 'tk_1');
    expect(t.transferred).toBe(true);
    expect(t.qrToken).toBeNull();
    expect(t.qrDataUrl).toBeNull();
  });

  it('prints without its QR when staff print the booking at the counter', async () => {
    // Otherwise the buyer who gave it away could simply ask the counter for it.
    const prisma = {
      booking: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'bk_abc123DEF',
          organizationId: 'org_1',
          status: 'CONFIRMED',
          reference: 'ETG-IND-2026-000042',
        }),
      },
      ticket: { findMany: jest.fn().mockResolvedValue([transferred(), row({ id: 'tk_2' })]) },
    };
    const svc = new TicketsService(
      prisma as unknown as PrismaService,
      { sign: jest.fn().mockReturnValue('signed-token') } as unknown as QrService,
      { assertMember: jest.fn().mockResolvedValue(undefined) } as never,
      { record: jest.fn().mockResolvedValue(undefined) } as never,
    );
    const [gone, kept] = await svc.ticketsForBookingAsStaff(STAFF, 'bk_abc123DEF');
    expect(gone.qrDataUrl).toBeNull();
    expect(gone.transferred).toBe(true);
    // The negative control: an ordinary ticket on the same booking still prints.
    expect(kept.qrDataUrl).not.toBeNull();
  });

  it('changes nothing for a ticket that was never transferred', async () => {
    // Assigned to an attendee, but not transferred: the buyer still owns and presents it.
    const { svc } = setup([row({ attendeeUserId: 'friend-3', invites: [] })]);
    const [t] = await svc.wallet(BUYER);
    expect(t.transferred).toBe(false);
    expect(t.qrToken).toBe('signed-token');
    expect(t.ownedByViewer).toBe(true);
  });

  it('keeps it in the recipient’s wallet after they assign it onward', async () => {
    const { svc, findMany } = setup([]);
    await svc.wallet(RECIPIENT);
    expect(findMany.mock.calls[0][0].where.OR).toContainEqual({
      invites: {
        some: { kind: 'TRANSFER', status: 'ACCEPTED', acceptedByUserId: 'user-2' },
      },
    });
  });
});

/*
  Owner rule (2026-12): a suspended organizer is hidden from the public, but their customers keep
  their tickets. The wallet, the ticket page and a guest's tickets are read by owner or booking,
  never through the public catalogue, and none of them may start filtering on the organizer's
  status - a ticket bought before a suspension still has to get its holder through the door
  (whether the organizer can still scan it is the check-in rule, unchanged here).
*/
describe("TicketsService - a suspended organizer's customers keep their tickets", () => {
  const suspended = () => {
    const base = row();
    return row({
      eventSession: {
        ...base.eventSession,
        event: { ...base.eventSession.event, organization: { status: 'SUSPENDED' } },
      },
    });
  };

  it('the wallet still lists the ticket with its QR, and no query asks about the organizer', async () => {
    const { svc, findMany } = setup([suspended()]);
    const [t] = await svc.wallet(USER);
    expect(t.qrDataUrl).not.toBeNull();
    expect(organizerStatusFilters({ findMany })).toEqual([]);
  });

  it('a guest booking link still returns the tickets with their QR', async () => {
    const guestRow = row({ booking: { reference: 'ETG-IND-2026-000043', userId: null } });
    const { svc, findMany } = setup([
      { ...suspended(), booking: guestRow.booking, attendeeUserId: null } as never,
    ]);
    const tickets = await svc.ticketsForGuestBooking('bk_abc123DEF');
    expect(tickets).toHaveLength(1);
    expect(tickets[0].qrDataUrl).not.toBeNull();
    expect(organizerStatusFilters({ findMany })).toEqual([]);
  });
});

describe('TicketsService: a cancelled show', () => {
  const sessionWith = (status: string, eventStatus = 'PUBLISHED') => ({
    startsAt: new Date('2026-09-01T10:00:00.000Z'),
    endsAt: new Date('2026-09-01T13:00:00.000Z'),
    status,
    screen: null,
    event: {
      title: 'DevConf India 2026',
      slug: 'devconf-india-2026',
      experienceType: 'EVENT',
      status: eventStatus,
      cancelledAt: eventStatus === 'CANCELLED' ? new Date('2026-08-20T10:00:00.000Z') : null,
      venue: { name: 'Hall A', city: 'Bengaluru' },
    },
  });

  it('a cancelled session: the ticket is listed, marked cancelled, and has no code', async () => {
    const { svc } = setup([row({ eventSession: sessionWith('CANCELLED') })]);
    const [t] = await svc.wallet(USER);
    expect(t.showCancellation).toEqual({ scope: 'SHOW' });
    expect(t.qrToken).toBeNull();
    expect(t.qrDataUrl).toBeNull();
    // The ticket's own status is not touched: the refund decides that.
    expect(t.status).toBe('ACTIVE');
  });

  it('a cancelled event withholds the code on a date still to come', async () => {
    const { svc } = setup([row({ eventSession: sessionWith('SCHEDULED', 'CANCELLED') })]);
    const [t] = await svc.wallet(USER);
    expect(t.showCancellation).toEqual({ scope: 'EVENT' });
    expect(t.qrDataUrl).toBeNull();
  });

  it('a show going ahead keeps its code and says nothing about cancellation', async () => {
    const { svc } = setup([row({ eventSession: sessionWith('SCHEDULED') })]);
    const [t] = await svc.wallet(USER);
    expect(t.showCancellation).toBeNull();
    expect(t.qrDataUrl).not.toBeNull();
  });
});
