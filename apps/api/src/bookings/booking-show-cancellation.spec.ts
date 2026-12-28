import { BookingsService } from './bookings.service';

/*
  A cancelled show reads as cancelled on the buyer's own booking, list and detail.

  Cancelling a show leaves the booking CONFIRMED and its tickets ACTIVE until the organizer runs
  the refund, and the booking API sent neither the session's nor the event's status, so the web
  and the app both still showed a valid ticket. The read now says which was cancelled and where
  the refund stands - and nothing stored changes.
*/

const USER = { id: 'u-1', email: 'a@t.test', fullName: 'A', roles: [] } as never;
const stub = {} as never;

const booking = (sessionStatus: string, eventStatus: string, refunds: { status: string }[]) => ({
  id: 'bk-1',
  userId: 'u-1',
  status: 'CONFIRMED',
  totalMinor: 54500,
  paymentMethod: 'ONLINE',
  cashReturnedAt: null,
  tickets: [],
  taxLines: [],
  items: [],
  refunds,
  event: {
    title: 'Show',
    slug: 's',
    status: eventStatus,
    cancelledAt: eventStatus === 'CANCELLED' ? new Date('2026-08-20T10:00:00Z') : null,
    refundsEnabled: true,
    refundCutoffHours: 48,
    venue: { timezone: 'Asia/Kolkata', country: 'IN' },
  },
  eventSession: {
    startsAt: new Date('2026-08-26T03:28:00Z'),
    endsAt: new Date('2026-08-26T06:28:00Z'),
    status: sessionStatus,
    screen: null,
  },
});

function detail(row: unknown) {
  const prisma = {
    booking: { findUnique: jest.fn().mockResolvedValue(row) },
    showSeat: { findMany: jest.fn().mockResolvedValue([]) },
  };
  return new BookingsService(prisma as never, stub, stub, stub, stub, stub, stub, stub, stub);
}

function list(rows: unknown[]) {
  const findMany = jest.fn().mockReturnValue(rows);
  const prisma = {
    booking: { count: jest.fn().mockReturnValue(rows.length), findMany },
    $transaction: jest.fn((ops: unknown[]) => Promise.all(ops)),
  };
  const svc = new BookingsService(prisma as never, stub, stub, stub, stub, stub, stub, stub, stub);
  return { svc, findMany };
}

describe('booking detail: a cancelled show', () => {
  it('a cancelled session reads as cancelled, with the refund state beside it', async () => {
    const view = await detail(
      booking('CANCELLED', 'PUBLISHED', [{ status: 'REQUESTED' }]),
    ).getForUser(USER, 'bk-1');
    expect(view.showCancellation).toEqual({ scope: 'SHOW', refund: 'REQUESTED' });
    // Nothing stored is restated: the booking still says what it says.
    expect(view.status).toBe('CONFIRMED');
    expect(view.eventSession.status).toBe('CANCELLED');
    // The refund rows are read for their state, not handed out.
    expect('refunds' in view).toBe(false);
  });

  it('a cancelled event, no refund opened yet', async () => {
    const view = await detail(booking('SCHEDULED', 'CANCELLED', [])).getForUser(USER, 'bk-1');
    expect(view.showCancellation).toEqual({ scope: 'EVENT', refund: 'NOT_STARTED' });
  });

  it('a show going ahead carries no cancellation', async () => {
    const view = await detail(booking('SCHEDULED', 'PUBLISHED', [])).getForUser(USER, 'bk-1');
    expect(view.showCancellation).toBeNull();
  });
});

describe('booking list: a cancelled show', () => {
  it('every row says whether its show was cancelled, and where the refund stands', async () => {
    const { svc, findMany } = list([
      booking('CANCELLED', 'PUBLISHED', [{ status: 'PROCESSING' }]),
      booking('SCHEDULED', 'PUBLISHED', []),
    ]);
    const { data } = await svc.listForUser(USER, 1, 10);
    expect(data.map((row) => row.showCancellation)).toEqual([
      { scope: 'SHOW', refund: 'IN_PROGRESS' },
      null,
    ]);
    const include = findMany.mock.calls[0][0].include;
    expect(include.eventSession.select.status).toBe(true);
    expect(include.event.select.status).toBe(true);
  });
});
