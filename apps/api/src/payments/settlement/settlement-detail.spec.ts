import { SettlementService } from './settlement.service';

/*
  The settlement detail the admin console reads. What it must never do: present the buyer-paid
  fee as something taken from the organizer, invent a figure the bookings do not hold, or tell
  staff a release could move money while automatic payouts are switched off.
*/

const booking = (over: Record<string, unknown> = {}) => ({
  id: 'b1',
  reference: 'ETG-IND-2026-000101',
  status: 'CONFIRMED',
  confirmedAt: new Date('2026-11-25T10:20:00Z'),
  feeMode: 'CUSTOMER_PAYS',
  subtotalMinor: 24900,
  discountMinor: 0,
  customerFeeMinor: 498,
  organizerFeeMinor: 0,
  taxMinor: 0,
  _count: { tickets: 1 },
  ...over,
});

const payment = (
  id: string,
  b: ReturnType<typeof booking>,
  over: Record<string, unknown> = {},
) => ({
  id,
  amountMinor: b.subtotalMinor - b.discountMinor + b.customerFeeMinor + b.taxMinor,
  organizerNetMinor: b.subtotalMinor - b.discountMinor - b.organizerFeeMinor,
  platformFeeMinor: b.customerFeeMinor + b.organizerFeeMinor,
  refundedMinor: 0,
  status: 'SUCCEEDED',
  provider: 'razorpay',
  providerRef: `pay_${id}`,
  paidAt: new Date('2026-11-25T10:20:00Z'),
  booking: b,
  ...over,
});

function make(opts: {
  payments: ReturnType<typeof payment>[];
  config?: Record<string, unknown>;
  allocations?: Array<{ payoutId: string; _sum: { allocatedNetMinor: number } }>;
  payouts?: Array<Record<string, unknown>>;
  provider?: string;
  connectedAccountId?: string | null;
}) {
  const settlement = {
    id: 's1',
    organizationId: 'o1',
    eventId: 'e1',
    provider: opts.provider ?? 'razorpay',
    currency: 'inr',
    grossSalesMinor: opts.payments.reduce((s, p) => s + p.organizerNetMinor, 0),
    refundsMinor: 0,
    disputesMinor: 0,
    platformFeesMinor: opts.payments.reduce((s, p) => s + p.platformFeeMinor, 0),
    reserveMinor: 0,
    payableMinor: 0,
    transferredMinor: 0,
    connectedAccountId: opts.connectedAccountId ?? null,
    status: 'HELD',
    event: {
      title: 'Stitch and Spills',
      status: 'PUBLISHED',
      sessions: [{ endsAt: new Date('2026-11-29T09:30:00Z') }],
    },
    organization: { name: 'Stitch & Spills!' },
    payments: opts.payments,
  };
  const payoutFindMany = jest.fn().mockResolvedValue(opts.payouts ?? []);
  const prisma = {
    settlement: { findUnique: jest.fn().mockResolvedValue(settlement) },
    payoutAllocation: { groupBy: jest.fn().mockResolvedValue(opts.allocations ?? []) },
    payout: { findMany: payoutFindMany },
  };
  const values = opts.config ?? {};
  const config = { get: jest.fn((key: string) => values[key]) };
  const service = new SettlementService(
    prisma as never,
    {} as never,
    {} as never,
    config as never,
    {} as never,
  );
  return { service, payoutFindMany };
}

describe('SettlementService.get (admin detail)', () => {
  it('splits buyer-paid fees from what the organizer earns, from the bookings themselves', async () => {
    const a = booking();
    const b = booking({
      id: 'b2',
      reference: 'ETG-IND-2026-000102',
      subtotalMinor: 69900,
      customerFeeMinor: 1398,
    });
    const { service } = make({ payments: [payment('p1', a), payment('p2', b)] });

    const detail = await service.get('s1');

    expect(detail.breakdown).toEqual({
      ticketSalesMinor: 94800,
      discountMinor: 0,
      customerFeesMinor: 1896,
      organizerFeesMinor: 0,
      taxMinor: 0,
      collectedMinor: 96696,
      refundedToBuyersMinor: 0,
      organizerNetMinor: 94800,
      ticketCount: 2,
    });
    // The stored totals are untouched: gross is the organizer's share, fees sit beside it.
    expect(detail.grossSalesMinor).toBe(94800);
    expect(detail.platformFeesMinor).toBe(1896);
    expect(detail.payments.map((p) => p.booking?.reference)).toEqual([
      'ETG-IND-2026-000101',
      'ETG-IND-2026-000102',
    ]);
    expect(detail.eventEndsAt).toEqual(new Date('2026-11-29T09:30:00Z'));
    // The raw session list is not passed through; only the end the hold counts from.
    expect(detail.event).toEqual({ title: 'Stitch and Spills', status: 'PUBLISHED' });
  });

  it('counts organizer-borne fees as the organizer deduction they are', async () => {
    const a = booking({ feeMode: 'ORGANIZER_PAYS', customerFeeMinor: 0, organizerFeeMinor: 498 });
    const { service } = make({ payments: [payment('p1', a)] });

    const detail = await service.get('s1');

    expect(detail.breakdown?.organizerFeesMinor).toBe(498);
    expect(detail.breakdown?.customerFeesMinor).toBe(0);
    expect(detail.breakdown?.organizerNetMinor).toBe(24900 - 498);
  });

  it('says a release cannot move money while automatic payouts are switched off', async () => {
    const { service } = make({ payments: [payment('p1', booking())] });
    const detail = await service.get('s1');
    expect(detail.automaticTransfers).toEqual({
      enabled: false,
      reason: expect.stringMatching(/switched off.*bank transfer from Payouts/),
    });
  });

  it('names Razorpay Route when only Route is off', async () => {
    const { service } = make({
      payments: [payment('p1', booking())],
      config: { PAYOUT_EXECUTION_ENABLED: 'true' },
    });
    const detail = await service.get('s1');
    expect(detail.automaticTransfers?.enabled).toBe(false);
    expect(detail.automaticTransfers?.reason).toMatch(/Razorpay Route is switched off/);
  });

  it('reports transfers possible only with execution on, the provider on and an account', async () => {
    const { service } = make({
      payments: [payment('p1', booking())],
      provider: 'stripe',
      connectedAccountId: 'acct_1',
      config: { PAYOUT_EXECUTION_ENABLED: 'true' },
    });
    const detail = await service.get('s1');
    expect(detail.automaticTransfers).toEqual({ enabled: true, reason: null });
  });

  it('lists the bank-transfer payouts that settled this event, with its share of each', async () => {
    const { service, payoutFindMany } = make({
      payments: [payment('p1', booking())],
      allocations: [{ payoutId: 'po1', _sum: { allocatedNetMinor: 24900 } }],
      payouts: [
        {
          id: 'po1',
          status: 'PAID',
          netMinor: 30000,
          currency: 'INR',
          createdAt: new Date(),
          paidAt: new Date(),
          paidReference: 'UTR1',
        },
      ],
    });

    const detail = await service.get('s1');

    expect(payoutFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: 'o1',
          currency: 'INR',
          OR: [{ id: { in: ['po1'] } }, { eventId: 'e1' }],
        },
      }),
    );
    expect(detail.ledgerPayouts).toEqual([
      expect.objectContaining({ id: 'po1', status: 'PAID', allocatedToEventMinor: 24900 }),
    ]);
  });
});
