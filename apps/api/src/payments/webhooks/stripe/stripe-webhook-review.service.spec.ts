import { Reflector } from '@nestjs/core';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import { ADMIN_PERMISSION_KEY, MFA_RECENT_KEY, ROLES_KEY } from '../../../common/decorators';
import { MoneyPositionController } from '../../treasury/money-position.controller';
import { StripeWebhookReviewService } from './stripe-webhook-review.service';

const actor = { id: 'admin1' } as never;

interface World {
  user?: { roles: string[]; status: string } | null;
  payment?: { status: string; refundedMinor: number } | null;
  dispute?: { status: string } | null;
  settlement?: { transferredMinor: number; transferConfirmedAt: Date | null } | null;
  pi?: { status: string; amountReceivedMinor: number; amountRefundedMinor: number };
  disputeStatus?: string;
  transfer?: { amountMinor: number; amountReversedMinor: number };
}

function harness(
  row: Record<string, unknown> | null,
  afterStatus = 'PROCESSED',
  world: World = {},
) {
  let status = (row?.processingStatus as string) ?? null;
  const prisma = {
    user: {
      findUnique: jest.fn(async () =>
        world.user === undefined ? { roles: ['SUPER_ADMIN'], status: 'ACTIVE' } : world.user,
      ),
    },
    payment: { findFirst: jest.fn(async () => world.payment ?? null) },
    dispute: { findUnique: jest.fn(async () => world.dispute ?? null) },
    settlement: { findFirst: jest.fn(async () => world.settlement ?? null) },
    webhookEvent: {
      findUnique: jest.fn(async ({ select }: { select?: unknown }) =>
        select ? { processingStatus: status, errorMessage: null } : row,
      ),
      updateMany: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { processingStatus: string };
          data: { processingStatus: string };
        }) => {
          if (where.processingStatus !== status) return { count: 0 };
          status = data.processingStatus;
          return { count: 1 };
        },
      ),
    },
  };
  const processor = {
    process: jest.fn(async () => {
      status = afterStatus;
    }),
  };
  const audit = { record: jest.fn(async () => undefined) };
  const stripe = {
    configured: true,
    paymentIntentState: jest.fn(async () => {
      if (!world.pi) throw new Error('no pi');
      return world.pi;
    }),
    disputeStatus: jest.fn(async () => world.disputeStatus ?? 'needs_response'),
    transferState: jest.fn(
      async () => world.transfer ?? { amountMinor: 0, amountReversedMinor: 0 },
    ),
  };
  const svc = new StripeWebhookReviewService(
    prisma as never,
    processor as never,
    audit as never,
    stripe as never,
  );
  return { svc, prisma, processor, audit, stripe, status: () => status };
}

const row = (over: Record<string, unknown> = {}) => ({
  id: 'w1',
  provider: 'stripe',
  providerEventId: 'evt_dead',
  // A type we do not act on with money unless a test says otherwise.
  eventType: 'payout.paid',
  processingStatus: 'DEAD_LETTER',
  payload: { object: { id: 'po_1' } },
  attempts: 6,
  errorMessage: 'Booking not found',
  updatedAt: new Date(),
  ...over,
});

describe('StripeWebhookReviewService - clearing an event that holds the earnings sweep', () => {
  it('retry runs the event again with fresh attempts; processed clears it', async () => {
    const h = harness(row());
    const r = await h.svc.retry(actor, 'w1', 'booking restored');
    expect(h.prisma.webhookEvent.updateMany).toHaveBeenCalledWith({
      where: { id: 'w1', processingStatus: 'DEAD_LETTER' },
      data: { processingStatus: 'FAILED', attempts: 0 },
    });
    expect(h.processor.process).toHaveBeenCalledWith('w1');
    expect(r.processingStatus).toBe('PROCESSED');
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'admin1',
        action: 'WEBHOOK_RETRIED',
        entityId: 'w1',
        metadata: expect.objectContaining({
          previousStatus: 'DEAD_LETTER',
          resultStatus: 'PROCESSED',
          reason: 'booking restored',
        }),
      }),
    );
  });

  it('a retry that fails again says so and stays open (FAILED, retried by the worker)', async () => {
    const h = harness(row(), 'FAILED');
    const r = await h.svc.retry(actor, 'w1', 'try again');
    expect(r.processingStatus).toBe('FAILED');
  });

  it('mark reviewed closes it as IGNORED without applying it, reason on the row and audited', async () => {
    const h = harness(row());
    await h.svc.markReviewed(actor, 'w1', 'booking was deleted by the organizer');
    expect(h.processor.process).not.toHaveBeenCalled();
    expect(h.prisma.webhookEvent.updateMany).toHaveBeenCalledWith({
      where: { id: 'w1', processingStatus: 'DEAD_LETTER' },
      data: expect.objectContaining({
        processingStatus: 'IGNORED',
        errorMessage: 'Marked reviewed by an admin: booking was deleted by the organizer',
      }),
    });
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'WEBHOOK_MARKED_REVIEWED',
        metadata: expect.objectContaining({
          providerEventId: 'evt_dead',
          previousError: 'Booking not found',
          reason: 'booking was deleted by the organizer',
        }),
      }),
    );
  });

  it.each(['PROCESSED', 'IGNORED'])('refuses a %s event: nothing to clear', async (s) => {
    const h = harness(row({ processingStatus: s }));
    await expect(h.svc.markReviewed(actor, 'w1', 'x x x')).rejects.toThrow(/not stuck/);
    await expect(h.svc.retry(actor, 'w1', 'x x x')).rejects.toThrow(/not stuck/);
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('a PROCESSING row is refused while fresh, cleared once abandoned', async () => {
    // 59 minutes: a slow original run may still be going.
    const fresh = harness(
      row({ processingStatus: 'PROCESSING', updatedAt: new Date(Date.now() - 59 * 60_000) }),
    );
    await expect(fresh.svc.markReviewed(actor, 'w1', 'x x x')).rejects.toThrow(/not stuck/);
    const old = harness(
      row({ processingStatus: 'PROCESSING', updatedAt: new Date(Date.now() - 61 * 60_000) }),
    );
    await old.svc.markReviewed(actor, 'w1', 'handler died');
    expect(old.status()).toBe('IGNORED');
  });

  it('refuses another provider row or a missing one', async () => {
    await expect(
      harness(row({ provider: 'razorpay' })).svc.retry(actor, 'w1', 'x x x'),
    ).rejects.toThrow(/not found/);
    await expect(harness(null).svc.markReviewed(actor, 'w1', 'x x x')).rejects.toThrow(/not found/);
  });

  it('a row that changed under the reviewer is not touched (conditional update)', async () => {
    const h = harness(row());
    h.prisma.webhookEvent.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(h.svc.markReviewed(actor, 'w1', 'x x x')).rejects.toThrow(/changed/);
    expect(h.audit.record).not.toHaveBeenCalled();
  });
});

describe('StripeWebhookReviewService - Mark reviewed on a money event needs Stripe and us to agree', () => {
  const ev = (eventType: string, object: Record<string, unknown>) =>
    row({ eventType, payload: { object } });

  it('refuses a payment_intent.succeeded whose money Stripe took but we did not record', async () => {
    const h = harness(ev('payment_intent.succeeded', { id: 'pi_1' }), 'PROCESSED', {
      pi: { status: 'succeeded', amountReceivedMinor: 5000, amountRefundedMinor: 0 },
      payment: { status: 'PROCESSING', refundedMinor: 0 },
    });
    await expect(h.svc.markReviewed(actor, 'w1', 'looks fine')).rejects.toThrow(/Use Retry/);
    expect(h.status()).toBe('DEAD_LETTER');
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('refuses when we hold no payment at all for money Stripe took (late capture)', async () => {
    const h = harness(ev('checkout.session.completed', { payment_intent: 'pi_1' }), 'PROCESSED', {
      pi: { status: 'succeeded', amountReceivedMinor: 5000, amountRefundedMinor: 0 },
      payment: null,
    });
    await expect(h.svc.markReviewed(actor, 'w1', 'gone')).rejects.toThrow(/missing/);
  });

  it('allows it once the payment succeeded at Stripe and here', async () => {
    const h = harness(ev('payment_intent.succeeded', { id: 'pi_1' }), 'PROCESSED', {
      pi: { status: 'succeeded', amountReceivedMinor: 5000, amountRefundedMinor: 0 },
      payment: { status: 'SUCCEEDED', refundedMinor: 0 },
    });
    await h.svc.markReviewed(actor, 'w1', 'already applied by the sweep');
    expect(h.status()).toBe('IGNORED');
    expect(h.stripe.paymentIntentState).toHaveBeenCalledWith('pi_1');
  });

  it('refuses while the PaymentIntent is not final at Stripe', async () => {
    const h = harness(ev('payment_intent.payment_failed', { id: 'pi_1' }), 'PROCESSED', {
      pi: { status: 'processing', amountReceivedMinor: 0, amountRefundedMinor: 0 },
    });
    await expect(h.svc.markReviewed(actor, 'w1', 'x x x')).rejects.toThrow(/not final/);
  });

  it('allows a failed payment Stripe took no money for and we hold none', async () => {
    const h = harness(ev('payment_intent.payment_failed', { id: 'pi_1' }), 'PROCESSED', {
      pi: { status: 'requires_payment_method', amountReceivedMinor: 0, amountRefundedMinor: 0 },
      payment: null,
    });
    await h.svc.markReviewed(actor, 'w1', 'booking deleted');
    expect(h.status()).toBe('IGNORED');
  });

  it('refuses a charge.refunded until our refunds match Stripe', async () => {
    const h = harness(ev('charge.refunded', { id: 'ch_1', payment_intent: 'pi_1' }), 'PROCESSED', {
      pi: { status: 'succeeded', amountReceivedMinor: 5000, amountRefundedMinor: 2000 },
      payment: { status: 'SUCCEEDED', refundedMinor: 0 },
    });
    await expect(h.svc.markReviewed(actor, 'w1', 'x x x')).rejects.toThrow(/refunded 2000/);
    const ok = harness(ev('charge.refunded', { id: 'ch_1', payment_intent: 'pi_1' }), 'PROCESSED', {
      pi: { status: 'succeeded', amountReceivedMinor: 5000, amountRefundedMinor: 2000 },
      payment: { status: 'PARTIALLY_REFUNDED', refundedMinor: 2000 },
    });
    await ok.svc.markReviewed(actor, 'w1', 'refund recorded by hand');
    expect(ok.status()).toBe('IGNORED');
  });

  it('refuses a dispute event unless Stripe and we both hold the same final status', async () => {
    const open = harness(ev('charge.dispute.created', { id: 'dp_1' }), 'PROCESSED', {
      disputeStatus: 'needs_response',
    });
    await expect(open.svc.markReviewed(actor, 'w1', 'x x x')).rejects.toThrow(/not final/);
    const differ = harness(ev('charge.dispute.closed', { id: 'dp_1' }), 'PROCESSED', {
      disputeStatus: 'lost',
      dispute: { status: 'UNDER_REVIEW' },
    });
    await expect(differ.svc.markReviewed(actor, 'w1', 'x x x')).rejects.toThrow(/UNDER_REVIEW/);
    const agree = harness(ev('charge.dispute.closed', { id: 'dp_1' }), 'PROCESSED', {
      disputeStatus: 'lost',
      dispute: { status: 'LOST' },
    });
    await agree.svc.markReviewed(actor, 'w1', 'dispute already recorded');
    expect(agree.status()).toBe('IGNORED');
  });

  it('refuses a transfer.reversed our settlement has not taken in', async () => {
    const h = harness(ev('transfer.reversed', { id: 'tr_1' }), 'PROCESSED', {
      transfer: { amountMinor: 5000, amountReversedMinor: 5000 },
      settlement: { transferredMinor: 5000, transferConfirmedAt: new Date() },
    });
    await expect(h.svc.markReviewed(actor, 'w1', 'x x x')).rejects.toThrow(/stands at 0/);
    const ok = harness(ev('transfer.reversed', { id: 'tr_1' }), 'PROCESSED', {
      transfer: { amountMinor: 5000, amountReversedMinor: 5000 },
      settlement: { transferredMinor: 0, transferConfirmedAt: new Date() },
    });
    await ok.svc.markReviewed(actor, 'w1', 'reversal already recorded');
    expect(ok.status()).toBe('IGNORED');
  });

  it('refuses when Stripe cannot be asked', async () => {
    const h = harness(ev('payment_intent.succeeded', { id: 'pi_1' }), 'PROCESSED', {});
    await expect(h.svc.markReviewed(actor, 'w1', 'x x x')).rejects.toThrow(/could not be asked/);
  });

  it('a type we never act on with money needs no Stripe check', async () => {
    const h = harness(row({ eventType: 'payout.paid' }));
    await h.svc.markReviewed(actor, 'w1', 'not ours');
    expect(h.stripe.paymentIntentState).not.toHaveBeenCalled();
    expect(h.status()).toBe('IGNORED');
  });
});

describe('StripeWebhookReviewService - Super Admin is checked in the database', () => {
  it.each([
    ['no longer a Super Admin', { roles: ['ADMIN'], status: 'ACTIVE' }],
    ['suspended', { roles: ['SUPER_ADMIN'], status: 'SUSPENDED' }],
    ['deleted', null],
  ])('refuses an account that is %s, whatever its token says', async (_label, user) => {
    const h = harness(row(), 'PROCESSED', { user });
    await expect(h.svc.retry(actor, 'w1', 'x x x')).rejects.toThrow(/active Super Admin/);
    await expect(h.svc.markReviewed(actor, 'w1', 'x x x')).rejects.toThrow(/active Super Admin/);
    expect(h.processor.process).not.toHaveBeenCalled();
    expect(h.status()).toBe('DEAD_LETTER');
  });
});

describe('MoneyPositionController - who may clear a held event', () => {
  const reflector = new Reflector();
  it.each(['retryWebhook', 'markWebhookReviewed'] as const)(
    '%s is Super Admin with FINANCE_RESOLVE and a fresh second factor',
    (method) => {
      const handler = MoneyPositionController.prototype[method];
      expect(reflector.get(ROLES_KEY, handler)).toEqual([Role.SUPER_ADMIN]);
      expect(reflector.get(MFA_RECENT_KEY, handler)).toBe(true);
      expect(reflector.get(ADMIN_PERMISSION_KEY, handler)).toEqual([
        AdminPermission.FINANCE_RESOLVE,
      ]);
    },
  );
});
