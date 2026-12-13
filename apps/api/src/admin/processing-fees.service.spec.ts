import { AdminPermission } from '@eticketsgo/shared-types';
import { ADMIN_PERMISSION_KEY, MFA_RECENT_KEY } from '../common/decorators';
import { ProcessingFeesController } from './processing-fees.controller';
import { ProcessingFeesService } from './processing-fees.service';

/**
 * Changing the processing fee: who may, what is refused, and what is recorded.
 */

function harness(current: { percentBps: number; fixedMinor: number } | null) {
  const writes: Record<string, unknown[]> = { upsert: [], change: [], audit: [] };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue(current ? [current] : []),
    processingFeeSetting: { upsert: jest.fn(async (a: unknown) => writes.upsert.push(a)) },
    processingFeeSettingChange: { create: jest.fn(async (a: unknown) => writes.change.push(a)) },
  };
  const prisma = {
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    processingFeeSetting: { findMany: jest.fn().mockResolvedValue([]) },
    processingFeeSettingChange: { findMany: jest.fn().mockResolvedValue([]) },
    user: { findMany: jest.fn().mockResolvedValue([]) },
    taxRule: { count: jest.fn().mockResolvedValue(0) },
  };
  const audit = {
    recordInTransaction: jest.fn(async (_tx: unknown, e: unknown) => writes.audit.push(e)),
    afterCommit: jest.fn(),
  };
  const settings = { forget: jest.fn() };
  const service = new ProcessingFeesService(prisma as never, audit as never, settings as never);
  return { service, writes, prisma, settings, audit };
}

const SEEDED = { percentBps: 200, fixedMinor: 0 };
const USA = { percentBps: 300, fixedMinor: 30, reason: 'Cover Stripe 2.9% + 30c per charge' };

describe('ProcessingFeesService.update', () => {
  it('sets the rate, keeps old/new/who/why in the history and the audit log', async () => {
    const h = harness(SEEDED);
    await h.service.update('admin-1', 'usd', { ...USA, expected: SEEDED });
    expect(h.writes.upsert[0]).toMatchObject({
      where: { currency: 'USD' },
      update: { percentBps: 300, fixedMinor: 30, updatedByUserId: 'admin-1', reason: USA.reason },
    });
    expect(h.writes.change[0]).toEqual({
      data: {
        currency: 'USD',
        oldPercentBps: 200,
        oldFixedMinor: 0,
        newPercentBps: 300,
        newFixedMinor: 30,
        reason: USA.reason,
        actorUserId: 'admin-1',
      },
    });
    expect(h.writes.audit[0]).toMatchObject({
      actorUserId: 'admin-1',
      action: 'PROCESSING_FEE_UPDATED',
      entityType: 'ProcessingFeeSetting',
      entityId: 'USD',
      metadata: {
        before: { percentBps: 200, fixedMinor: 0 },
        after: { percentBps: 300, fixedMinor: 30 },
        reason: USA.reason,
        appliesTo: 'NEW_BOOKINGS_ONLY',
      },
    });
    expect(h.audit.afterCommit).toHaveBeenCalledTimes(1);
    // The listing cache forgets the old rate at once.
    expect(h.settings.forget).toHaveBeenCalled();
  });

  it('refuses when somebody changed the rate since it was read (no lost update)', async () => {
    const h = harness({ percentBps: 250, fixedMinor: 0 });
    await expect(
      h.service.update('admin-1', 'USD', { ...USA, expected: SEEDED }),
    ).rejects.toMatchObject({ response: { details: { reason: 'PROCESSING_FEE_MOVED' } } });
    expect(h.writes.upsert).toHaveLength(0);
    expect(h.writes.change).toHaveLength(0);
  });

  it.each([
    [{ percentBps: 1_001, fixedMinor: 0 }, 'PERCENT_RANGE'],
    [{ percentBps: -1, fixedMinor: 0 }, 'PERCENT_RANGE'],
    [{ percentBps: 2.5, fixedMinor: 0 }, 'PERCENT_RANGE'],
    [{ percentBps: 300, fixedMinor: 1_001 }, 'FIXED_RANGE'],
    [{ percentBps: 300, fixedMinor: -1 }, 'FIXED_RANGE'],
  ])('refuses out-of-range values %o', async (values, reason) => {
    const h = harness(SEEDED);
    await expect(
      h.service.update('admin-1', 'USD', { ...values, reason: USA.reason, expected: SEEDED }),
    ).rejects.toMatchObject({ response: { details: { reason } } });
    expect(h.writes.change).toHaveLength(0);
  });

  it('refuses without a reason, for an unknown market, and when nothing changes', async () => {
    const h = harness(SEEDED);
    await expect(
      h.service.update('admin-1', 'USD', { ...USA, reason: 'short', expected: SEEDED }),
    ).rejects.toMatchObject({ response: { details: { reason: 'REASON_REQUIRED' } } });
    await expect(
      h.service.update('admin-1', 'XYZ', { ...USA, expected: SEEDED }),
    ).rejects.toMatchObject({ response: { details: { reason: 'UNKNOWN_MARKET' } } });
    await expect(
      h.service.update('admin-1', 'USD', { ...SEEDED, reason: USA.reason, expected: SEEDED }),
    ).rejects.toMatchObject({ response: { details: { reason: 'UNCHANGED' } } });
    expect(h.writes.change).toHaveLength(0);
  });

  it('a market with no row yet is read as the default 2% and gets its first row', async () => {
    const h = harness(null);
    await h.service.update('admin-1', 'INR', {
      percentBps: 250,
      fixedMinor: 0,
      reason: 'India 2.5% while GST on fees is off',
      expected: SEEDED,
    });
    expect(h.writes.change[0]).toMatchObject({
      data: { oldPercentBps: null, oldFixedMinor: null, newPercentBps: 250 },
    });
  });
});

describe('ProcessingFeesService.list', () => {
  it('always shows India and USA, with the provider rate and the tax-on-fees warning', async () => {
    const h = harness(null);
    h.prisma.taxRule.count.mockImplementation(
      async ({ where }: { where: { currency: { in: string[] } } }) =>
        where.currency.in.includes('INR') ? 2 : 0,
    );
    const { markets } = await h.service.list();
    expect(markets.map((m) => [m.currency, m.percentBps, m.fixedMinor, m.configured])).toEqual([
      ['INR', 200, 0, false],
      ['USD', 200, 0, false],
    ]);
    expect(markets[0].provider.label).toBe('Razorpay 2% + 18% GST');
    expect(markets[1].provider.label).toBe('Stripe 2.9% + 30c');
    expect(markets.map((m) => m.taxOnFeesActive)).toEqual([true, false]);
  });
});

describe('ProcessingFeesController permissions', () => {
  const meta = (key: string, handler: keyof ProcessingFeesController) =>
    Reflect.getMetadata(key, ProcessingFeesController.prototype[handler]);

  it('reading needs PLATFORM_CONFIG_READ only', () => {
    expect(meta(ADMIN_PERMISSION_KEY, 'list')).toEqual([AdminPermission.PLATFORM_CONFIG_READ]);
    expect(meta(MFA_RECENT_KEY, 'list')).toBeUndefined();
  });

  it('changing needs the fee-schedule duties AND a fresh second factor', () => {
    expect(meta(ADMIN_PERMISSION_KEY, 'update')).toEqual([
      AdminPermission.PLATFORM_CONFIG,
      AdminPermission.FEE_SCHEDULE_APPROVE,
    ]);
    expect(meta(MFA_RECENT_KEY, 'update')).toBe(true);
  });

  it('the class default is the write, so a handler without a decorator fails closed', () => {
    expect(Reflect.getMetadata(ADMIN_PERMISSION_KEY, ProcessingFeesController)).toEqual([
      AdminPermission.PLATFORM_CONFIG,
      AdminPermission.FEE_SCHEDULE_APPROVE,
    ]);
  });
});
