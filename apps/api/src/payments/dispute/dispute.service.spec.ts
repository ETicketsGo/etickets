import { NotificationType } from '@eticketsgo/shared-types';
import { DisputeService, mapDisputeStatus } from './dispute.service';

describe('mapDisputeStatus', () => {
  it.each([
    ['needs_response', 'NEEDS_RESPONSE'],
    ['warning_needs_response', 'NEEDS_RESPONSE'],
    ['under_review', 'UNDER_REVIEW'],
    ['warning_under_review', 'UNDER_REVIEW'],
    ['won', 'WON'],
    ['lost', 'LOST'],
    ['warning_closed', 'WARNING_CLOSED'],
    ['charge_refunded', 'CLOSED'],
  ])('%s → %s', (stripe, expected) => {
    expect(mapDisputeStatus(stripe)).toBe(expected);
  });
});

function makeService() {
  const disputes: Array<Record<string, unknown>> = [];
  const prisma = {
    payment: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'p1',
        booking: { id: 'b1', organizationId: 'org1', eventId: 'e1' },
      }),
    },
    dispute: {
      // No row yet by default: the first delivery about a dispute creates it.
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      upsert: jest.fn(async ({ create }: { create: Record<string, unknown> }) => {
        disputes.push(create);
        return create;
      }),
    },
    booking: {
      update: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue({
        reference: 'ETG-USA-2026-000031',
        event: { title: 'Boise Jazz Night' },
      }),
    },
    user: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { id: 'a1', email: 'ops@example.test', roles: ['SUPER_ADMIN'], adminGrants: [] },
        ]),
    },
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const notifications = { send: jest.fn().mockResolvedValue(undefined) };
  const settlements = { applyDispute: jest.fn().mockResolvedValue(undefined) };
  const service = new DisputeService(
    prisma as never,
    audit as never,
    notifications as never,
    settlements as never,
  );
  return { service, prisma, settlements, disputes, notifications };
}

describe('DisputeService.syncFromWebhook', () => {
  it('tells staff the amount, booking, event and reason, and nothing about the cardholder', async () => {
    const { service, notifications } = makeService();
    await service.syncFromWebhook({
      id: 'dp_9',
      payment_intent: 'pi_1',
      amount: 5000,
      currency: 'usd',
      reason: 'fraudulent',
      status: 'needs_response',
    } as never);
    const payload = notifications.send.mock.calls[0][0].payload;
    expect(payload).toMatchObject({
      disputeId: 'dp_9',
      amountMinor: 5000,
      currency: 'USD',
      reference: 'ETG-USA-2026-000031',
      eventTitle: 'Boise Jazz Night',
      reason: 'fraudulent',
      stage: 'CHARGEBACK',
    });
    expect(Object.keys(payload).sort()).toEqual([
      'amountMinor',
      'bookingId',
      'currency',
      'disputeId',
      'eventTitle',
      'organizationId',
      'reason',
      'reference',
      'stage',
    ]);
  });

  it('mirrors an open dispute, flags the booking, and blocks the settlement', async () => {
    const { service, prisma, settlements, disputes } = makeService();
    await service.syncFromWebhook({
      id: 'dp_1',
      payment_intent: 'pi_1',
      amount: 5000,
      currency: 'USD',
      reason: 'fraudulent',
      status: 'needs_response',
    });
    expect(disputes[0]).toMatchObject({
      providerDisputeId: 'dp_1',
      status: 'NEEDS_RESPONSE',
      eventId: 'e1',
    });
    expect(prisma.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'DISPUTED' } }),
    );
    expect(settlements.applyDispute).toHaveBeenCalledWith(
      'e1',
      'usd',
      expect.objectContaining({ open: true, lost: false, amountMinor: 5000 }),
    );
  });

  it('records a lost dispute for settlement recovery', async () => {
    const { service, settlements } = makeService();
    await service.syncFromWebhook({
      id: 'dp_2',
      payment_intent: 'pi_1',
      amount: 5000,
      currency: 'usd',
      status: 'lost',
    });
    expect(settlements.applyDispute).toHaveBeenCalledWith(
      'e1',
      'usd',
      expect.objectContaining({ lost: true }),
    );
  });

  /*
    Providers repeat a closed dispute's webhook, and every "lost" deducted the amount from the
    settlement again. Only the delivery that flips the dispute to LOST may record the loss.
  */
  it('does not record the loss again when the dispute was already lost', async () => {
    const { service, prisma, settlements } = makeService();
    prisma.dispute.findUnique.mockResolvedValue({ id: 'd1' });
    prisma.dispute.updateMany.mockResolvedValue({ count: 0 }); // already LOST
    await service.syncFromWebhook({
      id: 'dp_2',
      payment_intent: 'pi_1',
      amount: 5000,
      currency: 'usd',
      status: 'lost',
    });
    expect(prisma.dispute.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: { not: 'LOST' } },
      data: { status: 'LOST' },
    });
    expect(settlements.applyDispute).toHaveBeenCalledWith(
      'e1',
      'usd',
      expect.objectContaining({ lost: false }),
    );
  });

  it('records the loss when this delivery is the one that flips an open dispute to LOST', async () => {
    const { service, prisma, settlements } = makeService();
    prisma.dispute.findUnique.mockResolvedValue({ id: 'd1' });
    await service.syncFromWebhook({
      id: 'dp_2',
      payment_intent: 'pi_1',
      amount: 5000,
      currency: 'usd',
      status: 'lost',
    });
    expect(settlements.applyDispute).toHaveBeenCalledWith(
      'e1',
      'usd',
      expect.objectContaining({ lost: true }),
    );
  });
});

describe('DisputeService - a decided dispute is told to finance (PAYMENT_DISPUTE_CLOSED)', () => {
  const closedSends = (send: jest.Mock) =>
    send.mock.calls
      .map((c) => c[0])
      .filter((n) => n.type === NotificationType.PAYMENT_DISPUTE_CLOSED);

  it.each([
    ['lost', 'LOST'],
    ['won', 'WON'],
    ['warning_closed', 'WARNING_CLOSED'],
    // Razorpay's own terminal outcome (payment.dispute.closed): a fraud dispute closed.
    ['closed', 'CLOSED'],
  ])(
    'provider status %s sends the outcome %s, with money, booking and event only',
    async (raw, outcome) => {
      const { service, notifications } = makeService();
      await service.syncFromWebhook({
        id: 'dp_7',
        payment_intent: 'pi_1',
        amount: 5000,
        currency: 'usd',
        reason: 'fraudulent',
        status: raw,
      });
      const sent = closedSends(notifications.send);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        userId: 'a1',
        toEmail: 'ops@example.test',
        channels: ['in_app', 'email'],
      });
      expect(sent[0].payload).toEqual({
        disputeId: 'dp_7',
        organizationId: 'org1',
        bookingId: 'b1',
        amountMinor: 5000,
        currency: 'USD',
        outcome,
        previousStatus: 'NONE',
        reference: 'ETG-USA-2026-000031',
        eventTitle: 'Boise Jazz Night',
      });
      expect(
        notifications.send.mock.calls.some(
          (c) => c[0].type === NotificationType.PAYMENT_DISPUTE_OPENED,
        ),
      ).toBe(false);
    },
  );

  it('an unknown provider status (mapped to CLOSED) claims no decision and sends nothing', async () => {
    const { service, notifications } = makeService();
    await service.syncFromWebhook({
      id: 'dp_8',
      payment_intent: 'pi_1',
      amount: 5000,
      currency: 'usd',
      status: 'charge_refunded',
    });
    expect(notifications.send).not.toHaveBeenCalled();
  });

  it('a redelivered webhook for an outcome already stored is not told again', async () => {
    const { service, prisma, notifications } = makeService();
    prisma.dispute.findUnique.mockResolvedValue({ id: 'd1', status: 'LOST' });
    prisma.dispute.updateMany.mockResolvedValue({ count: 0 });
    await service.syncFromWebhook({
      id: 'dp_7',
      payment_intent: 'pi_1',
      amount: 5000,
      currency: 'usd',
      status: 'lost',
    });
    expect(closedSends(notifications.send)).toHaveLength(0);
  });

  it('a real reversal is told, naming the status it came from (part of the dedupe key)', async () => {
    const { service, prisma, notifications } = makeService();
    prisma.dispute.findUnique.mockResolvedValue({ id: 'd1', status: 'LOST' });
    await service.syncFromWebhook({
      id: 'dp_7',
      payment_intent: 'pi_1',
      amount: 5000,
      currency: 'usd',
      status: 'won',
    });
    const sent = closedSends(notifications.send);
    expect(sent).toHaveLength(1);
    expect(sent[0].payload).toMatchObject({ outcome: 'WON', previousStatus: 'LOST' });
  });

  it('only finance staff hear of it: an admin without FINANCE_READ is not told', async () => {
    const { service, prisma, notifications } = makeService();
    prisma.user.findMany.mockResolvedValue([
      {
        id: 'crm',
        email: 'crm@example.test',
        roles: ['ADMIN'],
        adminGrants: [{ permission: 'BOOKING_READ' }],
      },
      {
        id: 'fin',
        email: 'fin@example.test',
        roles: ['ADMIN'],
        adminGrants: [{ permission: 'FINANCE_READ' }],
      },
    ]);
    await service.syncFromWebhook({
      id: 'dp_9',
      payment_intent: 'pi_1',
      amount: 5000,
      currency: 'usd',
      status: 'lost',
    });
    expect(closedSends(notifications.send).map((n) => n.userId)).toEqual(['fin']);
  });
});

describe('DisputeService - an inquiry that becomes a chargeback is told again', () => {
  it('marks a Stripe warning_* status as INQUIRY and a real dispute as CHARGEBACK', async () => {
    const { service, notifications } = makeService();
    const base = { id: 'dp_5', payment_intent: 'pi_1', amount: 5000, currency: 'usd' };
    await service.syncFromWebhook({ ...base, status: 'warning_needs_response' });
    await service.syncFromWebhook({ ...base, status: 'needs_response' });
    const stages = notifications.send.mock.calls
      .map((c) => c[0])
      .filter((n) => n.type === NotificationType.PAYMENT_DISPUTE_OPENED)
      .map((n) => n.payload.stage);
    expect(stages).toEqual(['INQUIRY', 'CHARGEBACK']);
  });
});
