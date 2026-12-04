import {
  classifyStuckPayment,
  StuckPaymentReconciliationService,
  stuckPaymentAlert,
} from './stuck-payment-reconciliation.service';

/**
 * The daily check: every payment still open past its hold, judged against the provider.
 * Report only. These pin the classification and that the run writes nothing but its report.
 */
describe('classifyStuckPayment', () => {
  const base = { bookingStatus: 'EXPIRED', lateCaptures: [] as { kind: string; state: string }[] };

  it('the provider holds money we never recorded -> CAPTURED_NOT_RECORDED', () => {
    expect(
      classifyStuckPayment({
        ...base,
        verdict: { kind: 'captured', providerRef: 'pay_1', amountMinor: 100, currency: 'INR' },
      }).finding,
    ).toBe('CAPTURED_NOT_RECORDED');
  });

  it('a late capture refunded in full, payment still open -> REFUNDED_NOT_RECORDED', () => {
    expect(
      classifyStuckPayment({
        ...base,
        lateCaptures: [{ kind: 'UNPAYABLE_BOOKING', state: 'REFUND_PROCESSED' }],
        verdict: null,
      }).finding,
    ).toBe('REFUNDED_NOT_RECORDED');
  });

  it('a late capture still being worked -> LATE_CAPTURE_IN_HAND (not actionable)', () => {
    expect(
      classifyStuckPayment({
        ...base,
        lateCaptures: [{ kind: 'UNPAYABLE_BOOKING', state: 'REFUND_PENDING' }],
        verdict: null,
      }).finding,
    ).toBe('LATE_CAPTURE_IN_HAND');
  });

  it('nobody paid -> ABANDONED_NOT_CLOSED', () => {
    expect(classifyStuckPayment({ ...base, verdict: { kind: 'none' } }).finding).toBe(
      'ABANDONED_NOT_CLOSED',
    );
  });

  it('an attempt still open -> STILL_IN_PROGRESS; provider silent -> UNVERIFIABLE', () => {
    expect(
      classifyStuckPayment({
        ...base,
        verdict: { kind: 'in_progress', providerRef: 'pay_1', reason: 'x' },
      }).finding,
    ).toBe('STILL_IN_PROGRESS');
    expect(
      classifyStuckPayment({ ...base, verdict: { kind: 'unverifiable', reason: 'down' } }).finding,
    ).toBe('UNVERIFIABLE');
    expect(classifyStuckPayment({ ...base, verdict: null }).finding).toBe('UNVERIFIABLE');
  });
});

describe('StuckPaymentReconciliationService.run', () => {
  const now = new Date('2026-12-05T00:00:00Z');
  function make(
    payments: unknown[],
    late: Record<string, unknown[]> = {},
    orders: Record<string, unknown> = {},
  ) {
    const prisma = {
      payment: {
        findMany: jest.fn().mockResolvedValue(payments),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      lateCapture: {
        findMany: jest.fn(
          async ({ where }: { where: { bookingId: string } }) => late[where.bookingId] ?? [],
        ),
      },
      booking: { update: jest.fn(), updateMany: jest.fn() },
    };
    const provider = {
      findOrderPayments: jest.fn(async (id: string) => {
        const v = orders[id];
        if (v instanceof Error) throw v;
        return v ?? [];
      }),
      closeOrder: jest.fn(),
      refund: jest.fn(),
    };
    const resolver = { get: jest.fn(() => provider) };
    const audit = { record: jest.fn() };
    const alerts = { notify: jest.fn().mockResolvedValue({ raised: true }) };
    const service = new StuckPaymentReconciliationService(
      prisma as never,
      resolver as never,
      audit as never,
      alerts as never,
    );
    return { service, prisma, provider, audit, alerts, resolver };
  }
  const pay = (id: string, bookingId: string, provider: string, order: string | null) => ({
    id,
    bookingId,
    provider,
    providerOrderId: order,
    amountMinor: 25398,
    currency: provider === 'stripe' ? 'USD' : 'INR',
    booking: { status: 'EXPIRED' },
  });

  it('judges Razorpay and Stripe alike, writes nothing, audits and alerts once', async () => {
    const m = make(
      [
        pay('p1', 'b1', 'razorpay', 'order_1'),
        pay('p2', 'b2', 'stripe', 'cs_2'),
        pay('p3', 'b3', 'razorpay', 'order_3'),
        pay('p4', 'b4', 'razorpay', 'order_4'),
      ],
      { b4: [{ kind: 'UNPAYABLE_BOOKING', state: 'REFUND_PROCESSED' }] },
      {
        cs_2: [{ providerRef: 'pi_2', status: 'CAPTURED', amountMinor: 25398, currency: 'USD' }],
        order_3: new Error('timeout'),
      },
    );
    const report = await m.service.run(now);
    expect(report.counts).toEqual({
      ABANDONED_NOT_CLOSED: 1,
      CAPTURED_NOT_RECORDED: 1,
      UNVERIFIABLE: 1,
      REFUNDED_NOT_RECORDED: 1,
    });
    expect(report.actionable).toBe(4);
    // Read only: no write anywhere, no provider write.
    expect(m.prisma.payment.update).not.toHaveBeenCalled();
    expect(m.prisma.payment.updateMany).not.toHaveBeenCalled();
    expect(m.prisma.booking.update).not.toHaveBeenCalled();
    expect(m.provider.closeOrder).not.toHaveBeenCalled();
    expect(m.provider.refund).not.toHaveBeenCalled();
    // A booking with a late-capture record is judged on that record, not the order.
    expect(m.provider.findOrderPayments).not.toHaveBeenCalledWith('order_4');
    expect(m.audit.record).toHaveBeenCalledTimes(1);
    expect(m.audit.record.mock.calls[0][0].action).toBe('PAYMENT_STUCK_CHECK_RUN');
    expect(m.alerts.notify).toHaveBeenCalledTimes(1);
    const alert = m.alerts.notify.mock.calls[0][0];
    expect(alert).toMatchObject({ kind: 'PAYMENT_RECONCILIATION', key: '2026-12-05' });
    expect(alert.summary).toContain('1 captured payment');
  });

  it('only looks at payments past hold + grace + an hour, still open, booking gone or lapsed', async () => {
    const m = make([]);
    await m.service.run(now);
    const where = m.prisma.payment.findMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ['PROCESSING', 'AUTHORIZED'] });
    expect(where.createdAt.lt.getTime()).toBe(now.getTime() - (15 + 60) * 60_000);
  });

  it('nothing found -> no audit entry, no alert', async () => {
    const m = make([]);
    const r = await m.service.run(now);
    expect(r).toMatchObject({ examined: 0, actionable: 0 });
    expect(m.audit.record).not.toHaveBeenCalled();
    expect(m.alerts.notify).not.toHaveBeenCalled();
  });

  it('only work in hand -> audited, but no alert', async () => {
    const m = make([pay('p1', 'b1', 'razorpay', 'order_1')], {
      b1: [{ kind: 'UNPAYABLE_BOOKING', state: 'REFUND_PENDING' }],
    });
    const r = await m.service.run(now);
    expect(r.counts).toEqual({ LATE_CAPTURE_IN_HAND: 1 });
    expect(m.alerts.notify).not.toHaveBeenCalled();
  });

  it('never throws: a database failure is an empty run', async () => {
    const m = make([]);
    m.prisma.payment.findMany.mockRejectedValue(new Error('db down'));
    await expect(m.service.run(now)).resolves.toMatchObject({ examined: 0 });
  });

  it('the alert names at most ten payments and says nothing was changed', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      paymentId: `p${i}`,
      bookingId: `b${i}`,
      provider: 'razorpay',
      providerOrderId: `order_${i}`,
      amountMinor: 1,
      currency: 'INR',
      bookingStatus: 'EXPIRED',
      finding: 'ABANDONED_NOT_CLOSED' as const,
      detail: '',
    }));
    const alert = stuckPaymentAlert({
      checkedAt: now.toISOString(),
      examined: 12,
      counts: { ABANDONED_NOT_CLOSED: 12 },
      actionable: 12,
      rows,
    });
    expect(Object.keys(alert.facts).filter((k) => k.startsWith('payment'))).toHaveLength(10);
    expect(alert.where).toContain('Nothing was changed');
  });
});

/*
  2026-12: a booking the buyer cancelled while its checkout was open. The minute sweep settles
  these with bounded retries; whatever it could not settle must reach the daily report as
  actionable, and say that the buyer cancelled.
*/
describe('cancelled bookings in the daily report', () => {
  const now = new Date('2026-12-05T00:00:00Z');
  function run(orders: Record<string, unknown>) {
    const payments = Object.keys(orders).map((order, i) => ({
      id: `p${i}`,
      bookingId: `b${i}`,
      provider: order.startsWith('cs_') ? 'stripe' : 'razorpay',
      providerOrderId: order,
      amountMinor: 100,
      currency: 'INR',
      booking: { status: 'CANCELLED' },
    }));
    const prisma = {
      payment: { findMany: jest.fn().mockResolvedValue(payments) },
      lateCapture: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const provider = {
      findOrderPayments: jest.fn(async (id: string) => {
        const v = orders[id];
        if (v instanceof Error) throw v;
        return v;
      }),
    };
    const alerts = { notify: jest.fn().mockResolvedValue({ raised: true }) };
    const service = new StuckPaymentReconciliationService(
      prisma as never,
      { get: () => provider } as never,
      { record: jest.fn() } as never,
      alerts as never,
    );
    return { service, prisma, alerts };
  }

  it('the query does not exclude cancelled bookings', async () => {
    const m = run({});
    await m.service.run(now);
    const where = m.prisma.payment.findMany.mock.calls[0][0].where;
    expect(where.OR).toContainEqual({ booking: { status: { not: 'PENDING_PAYMENT' } } });
  });

  it('every unresolved cancelled checkout is actionable and names the cancel', async () => {
    const m = run({
      order_none: [],
      order_busy: [
        {
          providerRef: 'pay_b',
          status: 'PENDING',
          rawStatus: 'created',
          amountMinor: 1,
          currency: 'INR',
        },
      ],
      cs_down: new Error('timeout'),
      order_paid: [{ providerRef: 'pay_p', status: 'CAPTURED', amountMinor: 100, currency: 'INR' }],
    });
    const report = await m.service.run(now);
    expect(report.counts).toEqual({
      ABANDONED_NOT_CLOSED: 1,
      STILL_IN_PROGRESS: 1,
      UNVERIFIABLE: 1,
      CAPTURED_NOT_RECORDED: 1,
    });
    expect(report.actionable).toBe(4);
    expect(m.alerts.notify).toHaveBeenCalledTimes(1);
    const none = report.rows.find((r) => r.providerOrderId === 'order_none');
    expect(none?.detail).toMatch(/buyer cancelled/);
    expect(none?.detail).toContain('CHECKOUT_CANCELLED');
    for (const r of report.rows.filter((x) => x.finding !== 'CAPTURED_NOT_RECORDED')) {
      expect(r.detail).toMatch(/^The buyer cancelled while the checkout was open/);
      expect(r.bookingStatus).toBe('CANCELLED');
    }
  });
});
