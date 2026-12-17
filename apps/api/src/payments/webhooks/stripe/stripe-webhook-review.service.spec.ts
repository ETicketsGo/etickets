import { Reflector } from '@nestjs/core';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import { ADMIN_PERMISSION_KEY, MFA_RECENT_KEY, ROLES_KEY } from '../../../common/decorators';
import { MoneyPositionController } from '../../treasury/money-position.controller';
import { StripeWebhookReviewService } from './stripe-webhook-review.service';

const actor = { id: 'admin1' } as never;

function harness(row: Record<string, unknown> | null, afterStatus = 'PROCESSED') {
  let status = (row?.processingStatus as string) ?? null;
  const prisma = {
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
  const svc = new StripeWebhookReviewService(prisma as never, processor as never, audit as never);
  return { svc, prisma, processor, audit, status: () => status };
}

const row = (over: Record<string, unknown> = {}) => ({
  id: 'w1',
  provider: 'stripe',
  providerEventId: 'evt_dead',
  eventType: 'payment_intent.succeeded',
  processingStatus: 'DEAD_LETTER',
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
    const fresh = harness(row({ processingStatus: 'PROCESSING', updatedAt: new Date() }));
    await expect(fresh.svc.markReviewed(actor, 'w1', 'x x x')).rejects.toThrow(/not stuck/);
    const old = harness(
      row({ processingStatus: 'PROCESSING', updatedAt: new Date(Date.now() - 60 * 60_000) }),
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
