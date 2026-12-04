import 'reflect-metadata';
import { AdminService } from './admin.service';
import { paymentOutcomeWhere } from '../payments/reporting/payment-outcome.query';
import { OrganizationsService } from '../organizations/organizations.service';
import { EventsService } from '../events/events.service';
import { RefundsService } from '../refunds/refunds.service';

/**
 * Every admin queue searches in the DATABASE.
 *
 * ── THE DEFECT THIS LOCKS SHUT, IN FOUR PLACES ─────────────────────────────────────
 * Organizers, events, payments and refunds each had a search box that filtered the page already
 * fetched. Type a name that sits on page two and the console answers "nothing matches" with
 * total confidence, while the pager underneath still counts every row on the platform. On the
 * refunds queue it was worse than useless: the requests that need chasing are the OLD ones, and
 * those are precisely the ones never present in the newest fifteen rows.
 *
 * The "Search" button was decorative on all four - `SearchInput` renders one and calls
 * `onSubmit`, and none of these pages passed an `onSubmit`.
 *
 * These tests assert the clause reaches Prisma. They are about where the filtering happens, so
 * they read the `where` the service builds rather than counting rows.
 */
function prismaMock(extra: Record<string, unknown> = {}) {
  return {
    $transaction: jest.fn().mockResolvedValue([0, []]),
    // The admin event list's price and stock reads (`admin-event-ticketing.ts`).
    $queryRaw: jest.fn().mockResolvedValue([]),
    // The admin event list's page of ids and its count (`events/admin-event-list.ts`).
    $queryRawUnsafe: jest.fn().mockReturnValue('sql'),
    feedback: { groupBy: jest.fn().mockResolvedValue([]) },
    eventSession: { groupBy: jest.fn().mockResolvedValue([]) },
    organization: { count: jest.fn(), findMany: jest.fn() },
    event: { count: jest.fn(), findMany: jest.fn() },
    payment: { count: jest.fn(), findMany: jest.fn() },
    refund: { count: jest.fn(), findMany: jest.fn() },
    ...extra,
  };
}

/** The `where` a service handed to its count query. */
function whereOf(count: jest.Mock) {
  return count.mock.calls[0][0].where;
}

describe('organizer queue', () => {
  it('searches name, slug and registered legal name in Postgres', async () => {
    const count = jest.fn();
    const prisma = prismaMock({ organization: { count, findMany: jest.fn() } });
    const service = new OrganizationsService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await service.adminList(undefined, 1, 15, 'aurora');

    const where = whereOf(count);
    expect(where.OR).toEqual([
      { name: { contains: 'aurora', mode: 'insensitive' } },
      { slug: { contains: 'aurora', mode: 'insensitive' } },
      { legalName: { contains: 'aurora', mode: 'insensitive' } },
    ]);
  });

  it('counts open complaints for the page in one grouped query, not one per row', async () => {
    const rows = [
      { id: 'org-1', name: 'A' },
      { id: 'org-2', name: 'B' },
    ];
    const groupBy = jest.fn().mockResolvedValue([{ organizationId: 'org-1', _count: { _all: 3 } }]);
    const prisma = prismaMock({
      organization: { count: jest.fn(), findMany: jest.fn() },
      feedback: { groupBy },
      $transaction: jest.fn().mockResolvedValue([2, rows]),
    });
    const service = new OrganizationsService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const page = await service.adminList(undefined, 1, 15);

    expect(groupBy).toHaveBeenCalledTimes(1);
    expect(page.data.map((o) => [o.id, o.openComplaints])).toEqual([
      ['org-1', 3],
      // Never complained about is zero, not undefined - the cell would render nothing.
      ['org-2', 0],
    ]);
  });
});

describe('event moderation queue', () => {
  function service(prisma: unknown) {
    return new EventsService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }

  /*
    The event list picks its page of ids in SQL (see `events/admin-event-list.ts`), so what these
    read is the statement handed to `$queryRawUnsafe` and its parameters, not a Prisma `where`.
    The first call is the count, the second the page.
  */
  function eventPrisma(ids: string[], rows: unknown[] = ids.map((id) => ({ id })), extra = {}) {
    return prismaMock({
      $transaction: jest
        .fn()
        .mockResolvedValue([[{ count: BigInt(ids.length) }], ids.map((id) => ({ id }))]),
      event: { count: jest.fn(), findMany: jest.fn().mockResolvedValue(rows) },
      ...extra,
    });
  }

  it('searches title, organizer and city in Postgres', async () => {
    const prisma = eventPrisma([]);

    await service(prisma).adminList({ page: 1, pageSize: 15, q: 'sunburn' });

    const [sql, ...params] = (prisma.$queryRawUnsafe as jest.Mock).mock.calls[1];
    expect(sql).toContain('(e.title ILIKE $1 OR o.name ILIKE $1 OR v.city ILIKE $1)');
    expect(params).toEqual(['%sunburn%', 15, 0]);
  });

  it('puts the longest-waiting event first in the review queue, and the newest first elsewhere', async () => {
    const prisma = eventPrisma([]);

    await service(prisma).adminList({ page: 1, pageSize: 15, status: 'UNDER_REVIEW' as never });
    await service(prisma).adminList({ page: 1, pageSize: 15 });

    const calls = (prisma.$queryRawUnsafe as jest.Mock).mock.calls;
    expect(calls[1][0]).toContain('ORDER BY e."updatedAt" ASC NULLS LAST, e.id ASC');
    expect(calls[3][0]).toContain('ORDER BY e."updatedAt" DESC NULLS LAST, e.id DESC');
  });

  it('returns the page in the order the SQL chose, not the order Prisma loaded it in', async () => {
    const prisma = eventPrisma(['ev-b', 'ev-a'], [{ id: 'ev-a' }, { id: 'ev-b' }]);

    const page = await service(prisma).adminList({ page: 1, pageSize: 15, sort: 'title' });

    expect(page.data.map((e) => e.id)).toEqual(['ev-b', 'ev-a']);
    expect(page.meta).toMatchObject({ total: 2, sort: 'title', dir: 'asc' });
  });

  it('says when the event happens, not only when the row was edited', async () => {
    const prisma = eventPrisma(['ev-1'], [{ id: 'ev-1', title: 'Run' }], {
      eventSession: {
        groupBy: jest.fn().mockResolvedValue([
          {
            eventId: 'ev-1',
            _min: { startsAt: new Date('2026-10-01T18:00:00.000Z') },
            _max: { startsAt: new Date('2026-10-05T18:00:00.000Z') },
            _count: { _all: 5 },
          },
        ]),
      },
    });

    const page = await service(prisma).adminList({ page: 1, pageSize: 15 });

    expect(page.data[0]).toMatchObject({
      firstSessionAt: new Date('2026-10-01T18:00:00.000Z'),
      lastSessionAt: new Date('2026-10-05T18:00:00.000Z'),
      sessionCount: 5,
    });
  });

  it('reports an event with no session at all, because nobody can buy a ticket to it', async () => {
    const prisma = eventPrisma(['ev-2'], [{ id: 'ev-2', title: 'Empty' }]);

    const page = await service(prisma).adminList({ page: 1, pageSize: 15 });

    expect(page.data[0]).toMatchObject({
      sessionCount: 0,
      firstSessionAt: null,
      lastSessionAt: null,
      // No ticket stock either: said as "nothing yet", not as zero sold of zero.
      ticketing: { prices: [], capacity: null, sold: null },
    });
  });
});

describe('booking list', () => {
  it('also finds a booking by the title of its event', async () => {
    const count = jest.fn();
    const prisma = prismaMock({
      booking: { count, findMany: jest.fn() },
      $transaction: jest.fn().mockResolvedValue([0, []]),
    });
    const service = new AdminService(prisma as never, {} as never);

    await service.bookings({ page: 1, pageSize: 15, q: 'Garden Sessions' });

    expect(whereOf(count).OR).toContainEqual({
      event: { title: { contains: 'Garden Sessions', mode: 'insensitive' } },
    });
  });
});

describe('payment ledger', () => {
  it('searches provider reference, buyer email and booking reference in Postgres', async () => {
    const count = jest.fn();
    const prisma = prismaMock({ payment: { count, findMany: jest.fn() } });
    const service = new AdminService(prisma as never, {} as never);

    await service.payments({ page: 1, pageSize: 15, q: 'pay_abc' });

    // Inside `AND` now, beside the market/organizer/event/date filters that share `booking`.
    const where = whereOf(count);
    expect(where.AND).toEqual([
      {
        OR: [
          { providerRef: { contains: 'pay_abc', mode: 'insensitive' } },
          { booking: { buyerEmail: { contains: 'pay_abc', mode: 'insensitive' } } },
          { booking: { reference: { contains: 'pay_abc', mode: 'insensitive' } } },
          { booking: { event: { title: { contains: 'pay_abc', mode: 'insensitive' } } } },
        ],
      },
    ]);
  });

  it('names the sale a payment paid for', async () => {
    const rows = [
      {
        id: 'pm-1',
        status: 'SUCCEEDED',
        amountMinor: 21676,
        currency: 'INR',
        provider: 'razorpay',
        providerRef: 'pay_abc',
        createdAt: new Date(),
        bookingId: 'bk-1',
        booking: {
          buyerEmail: 'ada@example.test',
          reference: 'ETG-IND-2026-000027',
          event: { title: 'Concert Payant' },
        },
      },
    ];
    const prisma = prismaMock({ $transaction: jest.fn().mockResolvedValue([1, rows]) });
    const service = new AdminService(prisma as never, {} as never);

    const page = await service.payments({ page: 1, pageSize: 15 });

    expect(page.data[0]).toMatchObject({
      bookingReference: 'ETG-IND-2026-000027',
      eventTitle: 'Concert Payant',
      outcome: 'PAID',
    });
  });

  it('filters by outcome with the shared rules, not by the FAILED status', async () => {
    const count = jest.fn();
    const prisma = prismaMock({ payment: { count, findMany: jest.fn() } });
    const service = new AdminService(prisma as never, {} as never);

    await service.payments({ page: 1, pageSize: 15, outcome: 'PAYMENT_FAILED' });

    expect(whereOf(count).AND).toEqual([paymentOutcomeWhere('PAYMENT_FAILED')]);
  });

  it('says why a FAILED payment failed, beside its status (ADR-055)', async () => {
    const failed = (id: string, failureCode: string | null, gateway: boolean, booking: string) => ({
      id,
      status: 'FAILED',
      amountMinor: 1000,
      currency: 'INR',
      provider: 'razorpay',
      providerRef: gateway ? 'pay_1' : null,
      providerOrderId: gateway ? 'order_1' : null,
      providerStatus: failureCode === 'LATE_CAPTURE_REFUNDED' ? 'refunded' : null,
      failureCode,
      failureMessage: null,
      createdAt: new Date(),
      bookingId: `bk-${id}`,
      booking: {
        buyerEmail: 'b@example.test',
        reference: null,
        status: booking,
        event: { title: 'Show' },
      },
    });
    const rows = [
      failed('a', 'CHECKOUT_ABANDONED', true, 'EXPIRED'),
      failed('c', 'CHECKOUT_CANCELLED', true, 'CANCELLED'),
      failed('l', 'LATE_CAPTURE_REFUNDED', true, 'EXPIRED'),
      // The buyer cancelled before ever opening the gateway: FAILED, no code, no provider ids.
      failed('u', null, false, 'CANCELLED'),
      // The provider declined it, and the booking was cancelled afterwards: still a failure.
      failed('g', null, true, 'CANCELLED'),
    ];
    const prisma = prismaMock({ $transaction: jest.fn().mockResolvedValue([rows.length, rows]) });
    const service = new AdminService(prisma as never, {} as never);

    const page = await service.payments({ page: 1, pageSize: 15 });

    expect(page.data.map((p) => [p.id, p.outcome])).toEqual([
      ['a', 'CHECKOUT_ABANDONED'],
      ['c', 'CHECKOUT_CANCELLED'],
      ['l', 'LATE_CAPTURE_REFUNDED'],
      ['u', 'CHECKOUT_CANCELLED'],
      ['g', 'PAYMENT_FAILED'],
    ]);
    expect(page.data[2]).toMatchObject({
      failureCode: 'LATE_CAPTURE_REFUNDED',
      providerStatus: 'refunded',
    });
  });
});

describe('refund queue', () => {
  it('searches buyer email and booking reference in Postgres', async () => {
    const count = jest.fn();
    const prisma = prismaMock({ refund: { count, findMany: jest.fn() } });
    const service = new RefundsService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await service.adminList(undefined, 1, 15, 'ada@example.test');

    const where = whereOf(count);
    expect(where.AND).toEqual([
      {
        OR: [
          { booking: { buyerEmail: { contains: 'ada@example.test', mode: 'insensitive' } } },
          { booking: { reference: { contains: 'ada@example.test', mode: 'insensitive' } } },
        ],
      },
    ]);
  });
});
