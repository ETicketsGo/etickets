import { EventsService } from './events.service';

/**
 * The organizer's bookings list. An EXPIRED booking is an abandoned checkout: no money taken,
 * tickets released. It can be left out, and the list says how many were.
 */
const OWNER = { id: 'u-org', email: 'o@t.test', fullName: 'O', roles: [] } as never;

function setup(expiredCount = 14) {
  const count = jest.fn().mockImplementation(async ({ where }) => {
    if (where.status === 'EXPIRED') return expiredCount;
    return 20;
  });
  const findMany = jest.fn().mockResolvedValue([]);
  const prisma = {
    event: { findUnique: jest.fn().mockResolvedValue({ id: 'ev-1', organizationId: 'org-1' }) },
    booking: { count, findMany },
    $transaction: jest.fn().mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  const service = new EventsService(
    prisma as never,
    { assertMember: async () => undefined } as never,
    {} as never,
    {} as never,
    { get: () => undefined } as never,
    {} as never,
    {} as never,
  );
  return { service, count, findMany };
}

describe('organizer event orders: hideExpired', () => {
  it('leaves EXPIRED out and reports how many were hidden', async () => {
    const { service, count } = setup();
    const res = await service.orders(OWNER, 'ev-1', { page: 1, pageSize: 25, hideExpired: true });
    expect(count).toHaveBeenCalledWith({
      where: expect.objectContaining({ eventId: 'ev-1', status: { not: 'EXPIRED' } }),
    });
    expect(res.meta.total).toBe(20);
    expect(res.meta.expiredHidden).toBe(14);
  });

  it('is off by default: older clients see every booking', async () => {
    const { service, count } = setup();
    const res = await service.orders(OWNER, 'ev-1', { page: 1, pageSize: 25 });
    expect(count).toHaveBeenCalledTimes(1);
    expect(count.mock.calls[0][0].where.status).toBeUndefined();
    expect(res.meta.expiredHidden).toBe(0);
  });

  it('asking for EXPIRED shows them even when hideExpired is set', async () => {
    const { service, count } = setup();
    const res = await service.orders(OWNER, 'ev-1', {
      page: 1,
      pageSize: 25,
      status: 'EXPIRED',
      hideExpired: true,
    });
    expect(count.mock.calls[0][0].where.status).toBe('EXPIRED');
    expect(count).toHaveBeenCalledTimes(1);
    expect(res.meta.expiredHidden).toBe(0);
  });

  it('keeps search and another status filter working with the flag', async () => {
    const { service, count } = setup();
    const res = await service.orders(OWNER, 'ev-1', {
      page: 1,
      pageSize: 25,
      status: 'CONFIRMED',
      q: 'asha',
      hideExpired: true,
    });
    const where = count.mock.calls[0][0].where;
    expect(where.status).toBe('CONFIRMED');
    expect(where.OR).toBeDefined();
    // Filtering on another status hides nothing extra, so nothing is reported hidden.
    expect(res.meta.expiredHidden).toBe(0);
  });

  it('the hidden count honours the search', async () => {
    const { service, count } = setup();
    await service.orders(OWNER, 'ev-1', { page: 1, pageSize: 25, q: 'asha', hideExpired: true });
    const hiddenCountWhere = count.mock.calls
      .map((c) => c[0].where)
      .find((w) => w.status === 'EXPIRED');
    expect(hiddenCountWhere.OR).toBeDefined();
  });
});
