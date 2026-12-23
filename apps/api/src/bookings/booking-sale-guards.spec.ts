import { BookingsService } from './bookings.service';

/**
 * What the booking path must refuse to sell, and a discount it must refuse to give.
 *
 * Three facts were on file and not read at checkout: a ticket type the organizer had taken
 * off sale (`status`), a session that has already started (nothing marks a past date of a
 * run COMPLETED, so it still reads SCHEDULED), and which organization a discount code
 * belongs to — so one organizer's 100% code discounted another organizer's tickets.
 */
const IN_THREE_DAYS = () => new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
const A_MINUTE_AGO = () => new Date(Date.now() - 60 * 1000);

function coupon(organizationId: string | null, eventId: string | null = null) {
  return {
    eventId,
    id: `cp-${organizationId ?? 'platform'}`,
    organizationId,
    code: 'TENOFF',
    status: 'ACTIVE',
    type: 'PERCENT',
    value: 10,
    startsAt: null,
    endsAt: null,
    maxRedemptions: null,
    redemptions: 0,
  };
}

function setup(
  over: {
    startsAt?: Date;
    endsAt?: Date;
    sellDuringEvent?: boolean;
    sellDuringEventStopMinutes?: number;
    experienceType?: string;
    ticketStatus?: string;
    coupon?: unknown;
    organizationStatus?: string;
  } = {},
) {
  const session = {
    id: 'sess-1',
    eventId: 'ev-1',
    screenId: null,
    startsAt: over.startsAt ?? IN_THREE_DAYS(),
    endsAt: over.endsAt ?? new Date((over.startsAt ?? IN_THREE_DAYS()).getTime() + 3 * 3_600_000),
    status: 'SCHEDULED',
    event: {
      id: 'ev-1',
      organizationId: 'org-1',
      status: 'PUBLISHED',
      experienceType: over.experienceType ?? 'EVENT',
      sellDuringEvent: over.sellDuringEvent ?? false,
      sellDuringEventStopMinutes: over.sellDuringEventStopMinutes ?? 0,
      feeMode: 'CUSTOMER_PAYS',
      isFree: false,
      category: 'Music',
      venue: { country: 'India', region: 'Karnataka', city: 'Bengaluru' },
      organization: {
        registeredCountry: 'India',
        registeredRegion: 'Karnataka',
        cashPaymentsEnabled: false,
        name: 'Aurora Live',
        status: over.organizationStatus ?? 'APPROVED',
      },
    },
    screen: null,
  };
  const ticketType = {
    id: 'tt-1',
    eventSessionId: 'sess-1',
    name: 'General',
    priceMinor: 50_000,
    currency: 'INR',
    maxPerOrder: 10,
    salesStartAt: null,
    salesEndAt: null,
    status: over.ticketStatus ?? 'ACTIVE',
    seatCategoryId: null,
    seatCategory: null,
  };
  const prisma = {
    eventSession: { findUnique: jest.fn().mockResolvedValue(session) },
    ticketType: { findMany: jest.fn().mockResolvedValue([ticketType]) },
    // The lazy expiry sweep `create` runs first; nothing stale here.
    booking: { findMany: jest.fn().mockResolvedValue([]) },
    coupon: { findUnique: jest.fn().mockResolvedValue(over.coupon ?? null) },
    $transaction: jest.fn(),
  };
  const pricingStrategies = {
    quote: jest.fn().mockReturnValue({
      subtotalMinor: 100_000,
      lines: [
        { ticketTypeId: 'tt-1', quantity: 2, unitPriceMinor: 50_000, lineTotalMinor: 100_000 },
      ],
    }),
  };
  const pricing = {
    quote: jest
      .fn()
      .mockImplementation(async (subtotal: number, _mode: string, discount: number, currency) => ({
        currency,
        subtotalMinor: subtotal,
        discountMinor: discount,
        netSubtotalMinor: subtotal - discount,
        bookingFeeMinor: 0,
        paymentFeeMinor: 0,
        customerFeeMinor: 0,
        organizerFeeMinor: 0,
        taxLines: [],
        taxMinor: 0,
        totalMinor: subtotal - discount,
      })),
  };
  const stub = {} as never;
  const service = new BookingsService(
    prisma as never,
    pricing as never,
    pricingStrategies as never,
    { record: jest.fn().mockResolvedValue(undefined) } as never, // audit
    stub, // inventory
    stub, // addOnInventory
    stub, // metrics
    stub, // lockShadow
    stub, // bookingShadow
  );
  return { service, prisma, pricing };
}

const cart = (couponCode?: string) =>
  ({
    eventSessionId: 'sess-1',
    buyerName: 'B',
    buyerEmail: 'b@t.test',
    items: [{ ticketTypeId: 'tt-1', quantity: 2 }],
    ...(couponCode ? { couponCode } : {}),
  }) as never;

describe('a ticket type taken off sale', () => {
  it('cannot be booked', async () => {
    const { service, prisma } = setup({ ticketStatus: 'INACTIVE' });
    await expect(service.create(null, cart())).rejects.toThrow(/General is not on sale/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('cannot be quoted', async () => {
    const { service, pricing } = setup({ ticketStatus: 'INACTIVE' });
    await expect(service.quote(cart())).rejects.toThrow(/General is not on sale/);
    expect(pricing.quote).not.toHaveBeenCalled();
  });
});

describe('a session that has already started', () => {
  it('cannot be booked, even though it still reads SCHEDULED', async () => {
    const { service, prisma } = setup({ startsAt: A_MINUTE_AGO() });
    await expect(service.create(null, cart())).rejects.toThrow(/already started/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('cannot be quoted', async () => {
    const { service, pricing } = setup({ startsAt: A_MINUTE_AGO() });
    await expect(service.quote(cart())).rejects.toThrow(/already started/);
    expect(pricing.quote).not.toHaveBeenCalled();
  });

  it('a future session still quotes', async () => {
    const { service } = setup();
    await expect(service.quote(cart())).resolves.toMatchObject({ fees: { totalMinor: 100_000 } });
  });
});

describe('an event that keeps selling while it runs', () => {
  const STARTED_AN_HOUR_AGO = () => new Date(Date.now() - 60 * 60 * 1000);
  const ENDS_IN_TWO_HOURS = () => new Date(Date.now() + 2 * 60 * 60 * 1000);
  const running = (over: Record<string, unknown> = {}) =>
    setup({
      startsAt: STARTED_AN_HOUR_AGO(),
      endsAt: ENDS_IN_TWO_HOURS(),
      sellDuringEvent: true,
      ...over,
    });

  it('quotes a running session while sales are open', async () => {
    const { service } = running();
    await expect(service.quote(cart())).resolves.toMatchObject({ fees: { totalMinor: 100_000 } });
  });

  it('lets a running session be booked while sales are open', async () => {
    const { service, prisma } = running();
    // Past the gate: it goes on to read the ticket types. What the mocks do after that is
    // not this test's business, only that the refusal is not the sales gate's.
    const err = await service.create(null, cart()).catch((e: Error) => e);
    expect(prisma.ticketType.findMany).toHaveBeenCalled();
    expect(String((err as Error | undefined)?.message ?? '')).not.toMatch(
      /already started|sales for this show have closed/,
    );
  });

  it('refuses once the stop-before-end minutes are reached', async () => {
    const { service, prisma, pricing } = running({ sellDuringEventStopMinutes: 150 });
    await expect(service.create(null, cart())).rejects.toThrow(
      /Ticket sales for this show have closed/,
    );
    await expect(service.quote(cart())).rejects.toThrow(/Ticket sales for this show have closed/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(pricing.quote).not.toHaveBeenCalled();
  });

  it('refuses after the end', async () => {
    const { service } = running({
      startsAt: new Date(Date.now() - 3 * 3_600_000),
      endsAt: A_MINUTE_AGO(),
    });
    await expect(service.quote(cart())).rejects.toThrow(/Ticket sales for this show have closed/);
  });

  it('still closes at the start when the setting is off', async () => {
    const { service } = running({ sellDuringEvent: false });
    await expect(service.create(null, cart())).rejects.toThrow(/already started/);
    await expect(service.quote(cart())).rejects.toThrow(/already started/);
  });

  it('a counter sale follows the same rule', async () => {
    const staff = { id: 'staff-1' } as never;
    const counter = (over: Record<string, unknown>) => {
      const { service, prisma } = running(over);
      return {
        prisma,
        sell: () =>
          service.create(staff, cart(), undefined, undefined, { counterSale: true } as never),
      };
    };
    const off = counter({ sellDuringEvent: false });
    await expect(off.sell()).rejects.toThrow(/already started/);
    const closed = counter({ sellDuringEventStopMinutes: 150 });
    await expect(closed.sell()).rejects.toThrow(/Ticket sales for this show have closed/);
    const open = counter({});
    const err = await open.sell().catch((e: Error) => e);
    expect(open.prisma.ticketType.findMany).toHaveBeenCalled();
    expect(String((err as Error | undefined)?.message ?? '')).not.toMatch(
      /already started|sales for this show have closed/,
    );
  });

  it('ignores the setting for a cinema showtime', async () => {
    const { service } = running({ experienceType: 'MOVIE' });
    await expect(service.quote(cart())).rejects.toThrow(/already started/);
  });
});

describe('a suspended organizer', () => {
  /*
    `SUSPENDED` sat in the schema for the whole life of this codebase with nothing writing it and
    nothing reading it. An admin had a status that meant nothing, and a suspend button that left
    the organizer's events on sale would have been a promise the platform did not keep.
  */
  it('cannot sell a ticket', async () => {
    const { service, prisma } = setup({ organizationStatus: 'SUSPENDED' });

    await expect(service.create(null, cart())).rejects.toThrow(
      /Aurora Live is not selling tickets at the moment/,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('cannot even be quoted, so nothing quotes a price it will not honour', async () => {
    const { service, pricing } = setup({ organizationStatus: 'SUSPENDED' });

    await expect(service.quote(cart())).rejects.toThrow(/not selling tickets at the moment/);
    expect(pricing.quote).not.toHaveBeenCalled();
  });

  it('sells again the moment it is reinstated, with nothing to undo', async () => {
    const { service } = setup({ organizationStatus: 'APPROVED' });

    await expect(service.quote(cart())).resolves.toMatchObject({ fees: { totalMinor: 100_000 } });
  });

  /*
    Owner rule (2026-12): a suspended organizer's events take no new bookings, on every path.
    The refusal carries a stable code so a client can key on it, and a plain ASCII sentence.
  */
  it('refuses with the stable ORGANIZER_NOT_SELLING code (HTTP 409) and plain ASCII copy', async () => {
    const { service } = setup({ organizationStatus: 'SUSPENDED' });

    const err = await service.create(null, cart()).catch((e: unknown) => e);
    const body = (err as { getResponse(): { code: string; message: string } }).getResponse();
    expect(body.code).toBe('ORGANIZER_NOT_SELLING');
    expect((err as { getStatus(): number }).getStatus()).toBe(409);
    // House rule: ASCII only, no curly quotes or long dashes.
    expect(body.message).toMatch(/^[\x20-\x7E]+$/);
  });

  it('refuses a signed-in buyer the same as a guest', async () => {
    const { service, prisma } = setup({ organizationStatus: 'SUSPENDED' });
    const user = { id: 'u-1', email: 'u@t.test', roles: ['CUSTOMER'] } as never;

    await expect(service.create(user, cart())).rejects.toThrow(/not selling tickets/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a reserved-seating cart before any seat is looked at or held', async () => {
    const { service, prisma } = setup({ organizationStatus: 'SUSPENDED' });
    const seated = {
      eventSessionId: 'sess-1',
      buyerName: 'B',
      buyerEmail: 'b@t.test',
      items: [{ ticketTypeId: 'tt-1', quantity: 1, seatIds: ['ckseat000000000000000001'] }],
    } as never;

    await expect(service.create(null, seated)).rejects.toThrow(/not selling tickets/);
    // Refused at the session, before ticket types, seats or a transaction.
    expect(prisma.ticketType.findMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each(['PENDING', 'REJECTED'])(
    'an organizer that is %s is refused the same way (only APPROVED sells)',
    async (organizationStatus) => {
      const { service, prisma, pricing } = setup({ organizationStatus });

      await expect(service.create(null, cart())).rejects.toThrow(/not selling tickets/);
      await expect(service.quote(cart())).rejects.toThrow(/not selling tickets/);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(pricing.quote).not.toHaveBeenCalled();
    },
  );

  it('publishes no discount offers for a suspended organizer session', async () => {
    const { service, prisma } = setup();
    (prisma.eventSession.findUnique as jest.Mock).mockResolvedValueOnce({
      event: { organizationId: 'org-1', organization: { status: 'SUSPENDED' } },
    });
    const couponFindMany = jest.fn().mockResolvedValue([coupon('org-1')]);
    (prisma.coupon as unknown as { findMany: jest.Mock }).findMany = couponFindMany;

    await expect(service.publicOffers('sess-1')).resolves.toEqual([]);
    expect(couponFindMany).not.toHaveBeenCalled();
  });
});

describe('a discount code from another organization', () => {
  it('is not applied to this organization’s tickets', async () => {
    const { service, pricing } = setup({ coupon: coupon('org-2') });
    const res = await service.quote(cart('TENOFF'));

    expect(res.coupon).toEqual({ code: 'TENOFF', applied: false });
    // No discount reached the price.
    expect(pricing.quote.mock.calls[0][2]).toBe(0);
  });

  it('is applied when it is the selling organization’s own', async () => {
    const { service, pricing } = setup({ coupon: coupon('org-1') });
    const res = await service.quote(cart('TENOFF'));

    expect(res.coupon).toEqual({ code: 'TENOFF', applied: true });
    expect(pricing.quote.mock.calls[0][2]).toBe(10_000);
  });

  it('is applied when it is platform-wide', async () => {
    const { service } = setup({ coupon: coupon(null) });
    const res = await service.quote(cart('TENOFF'));
    expect(res.coupon.applied).toBe(true);
  });
});

describe('a discount code limited to one event', () => {
  it('applies on its own event', async () => {
    const { service, pricing } = setup({ coupon: coupon('org-1', 'ev-1') });
    const res = await service.quote(cart('TENOFF'));
    expect(res.coupon).toEqual({ code: 'TENOFF', applied: true });
    expect(pricing.quote.mock.calls[0][2]).toBe(10_000);
  });

  it('is refused on another event of the same organizer, with a plain message', async () => {
    const { service, pricing } = setup({ coupon: coupon('org-1', 'ev-other') });
    const res = await service.quote(cart('TENOFF'));
    expect(res.coupon).toEqual({
      code: 'TENOFF',
      applied: false,
      message: 'That code is for a different event, so it cannot be used for this one.',
    });
    expect(pricing.quote.mock.calls[0][2]).toBe(0);
  });

  it('an organization-wide code (no event) still applies to every event, unchanged', async () => {
    const { service, pricing } = setup({ coupon: coupon('org-1', null) });
    const res = await service.quote(cart('TENOFF'));
    expect(res.coupon).toEqual({ code: 'TENOFF', applied: true });
    expect(pricing.quote.mock.calls[0][2]).toBe(10_000);
  });

  it("another organizer's event-scoped code still reads as unknown (no message)", async () => {
    const { service } = setup({ coupon: coupon('org-2', 'ev-1') });
    const res = await service.quote(cart('TENOFF'));
    expect(res.coupon).toEqual({ code: 'TENOFF', applied: false });
  });

  it('public offers only list a scoped code on its own event', async () => {
    const { service, prisma } = setup();
    (prisma.eventSession.findUnique as jest.Mock).mockResolvedValueOnce({
      eventId: 'ev-1',
      event: { organizationId: 'org-1', organization: { status: 'APPROVED' } },
    });
    const findMany = jest.fn().mockResolvedValue([]);
    (prisma.coupon as unknown as { findMany: jest.Mock }).findMany = findMany;
    await service.publicOffers('sess-1');
    expect(findMany.mock.calls[0][0].where.AND).toContainEqual({
      OR: [{ eventId: null }, { eventId: 'ev-1' }],
    });
  });
});
