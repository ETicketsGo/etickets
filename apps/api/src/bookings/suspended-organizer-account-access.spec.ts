import { BookingsService } from './bookings.service';
import { organizerStatusFilters } from '../organizations/test-support/organizer-status-filter';

/**
 * A suspended organizer's customers keep their order history and booking pages.
 *
 * Owner rule (2026-12): suspended organizers are hidden from the public and sell nothing new, but
 * "preserve existing customers' ticket access, refund rights, order history and authorized
 * support access". These reads go by owner or by booking id, never through the public catalogue;
 * this pins that a suspension changes none of them, and that none of their queries filter on the
 * organizer's status.
 */
const BUYER = { id: 'u-1', email: 'buyer@example.test', roles: ['CUSTOMER'] } as never;

function booking() {
  return {
    id: 'bk-1',
    userId: 'u-1',
    organizationId: 'org-1',
    reference: 'ETG-IND-2026-000099',
    status: 'CONFIRMED',
    customerFeeMinor: 0,
    items: [],
    payment: null,
    tickets: [
      {
        id: 'tk-1',
        seatLabel: null,
        seat: null,
        ticketType: { name: 'General' },
      },
    ],
    taxLines: [],
    event: {
      id: 'ev-1',
      title: 'Gig',
      slug: 'gig',
      refundsEnabled: true,
      refundCutoffHours: 24,
      refundPolicy: null,
      attendanceMode: 'IN_PERSON',
      organization: { id: 'org-1', name: 'Aurora Live', status: 'SUSPENDED' },
      venue: { timezone: 'Asia/Kolkata', country: 'India', name: 'Hall', city: 'Bengaluru' },
    },
    eventSession: { id: 'sess-1', startsAt: new Date('2027-01-10T14:00:00Z'), screen: null },
  };
}

function setup() {
  const row = booking();
  const prisma = {
    booking: {
      findUnique: jest.fn().mockResolvedValue(row),
      findMany: jest.fn().mockResolvedValue([row]),
      count: jest.fn().mockResolvedValue(1),
    },
    showSeat: { findMany: jest.fn().mockResolvedValue([]) },
    lateCapture: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  const stub = {} as never;
  const service = new BookingsService(
    prisma as never,
    stub, // pricing
    stub, // pricingStrategies
    { record: jest.fn().mockResolvedValue(undefined) } as never, // audit
    stub, // inventory
    stub, // addOnInventory
    stub, // metrics
    stub, // lockShadow
    stub, // bookingShadow
  );
  return { service, prisma };
}

describe("BookingsService - a suspended organizer's customers keep their bookings", () => {
  it('the buyer still sees the booking with its tickets', async () => {
    const { service, prisma } = setup();
    const view = await service.getForUser(BUYER, 'bk-1');
    expect(view.reference).toBe('ETG-IND-2026-000099');
    expect(view.tickets).toHaveLength(1);
    expect(organizerStatusFilters(prisma)).toEqual([]);
  });

  it('the buyer still sees it in their order history', async () => {
    const { service, prisma } = setup();
    const page = await service.listForUser(BUYER, 1, 20);
    expect(page.meta.total).toBe(1);
    expect(page.data).toHaveLength(1);
    expect(organizerStatusFilters(prisma)).toEqual([]);
  });

  it('authorized support staff can still open it', async () => {
    const { service, prisma } = setup();
    const authorize = jest.fn().mockResolvedValue(undefined);
    const view = await service.getForStaff('bk-1', authorize);
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ id: 'bk-1' }));
    expect(view.reference).toBe('ETG-IND-2026-000099');
    expect(organizerStatusFilters(prisma)).toEqual([]);
  });
});
