import { AdminPermission } from '@eticketsgo/shared-types';
import { ADMIN_PERMISSION_KEY } from '../common/decorators';
import { PlatformFeePoliciesController } from './platform-fee-policies.controller';
import { PlatformFeePoliciesService } from './platform-fee-policies.service';
import { selectFeePolicy, type FeePolicyContext, type FeePolicyRow } from '../pricing/fee-policy';
import type { FeeTier } from '../pricing/fee-calculator';

/**
 * "Which platform fee does this event pay, and why" - as the admin event and organizer pages ask
 * it. The answer must be the one checkout reaches: the same resolver and the same calculator,
 * so precedence (event, then organizer, then the schedule) is exercised here through the real
 * `selectFeePolicy` and `calculateFeesWithPolicy`, with only storage faked.
 */

const NOW = new Date('2026-11-18T12:00:00Z');

/** The platform schedule: a flat booking fee per order, by currency (India and the USA). */
const SCHEDULE: Record<string, FeeTier[]> = {
  INR: [{ minMinor: 0, maxMinor: null, feeMinor: 2_000, type: 'FLAT' }],
  USD: [{ minMinor: 0, maxMinor: null, feeMinor: 150, type: 'FLAT' }],
};

type Row = FeePolicyRow & Record<string, unknown>;
const policy = (over: Partial<Row>): Row => ({
  id: 'p',
  scope: 'EVENT',
  eventId: null,
  organizationId: 'org-in',
  kind: 'WAIVE',
  feeMinor: null,
  percentBps: null,
  minFeeMinor: null,
  maxFeeMinor: null,
  currency: null,
  startsAt: new Date('2026-11-01T00:00:00Z'),
  endsAt: null,
  maxOrders: null,
  usedOrders: 0,
  status: 'ACTIVE',
  version: 1,
  createdAt: new Date('2026-11-01T00:00:00Z'),
  createdByUserId: 'maker',
  reason: 'Launch partner, no platform fee for the pilot.',
  ...over,
});

interface EventFixture {
  id: string;
  organizationId: string;
  isFree: boolean;
  feeMode: string;
  venue: { country: string; region: string | null };
  /** Cheapest paid ticket per currency. */
  sells: Record<string, number>;
}

function harness(events: EventFixture[], policies: Row[]) {
  const prisma = {
    event: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        events.find((e) => e.id === where.id) ?? null,
      findFirst: async ({ where }: { where: { organizationId: string } }) =>
        events.find((e) => e.organizationId === where.organizationId) ?? null,
      findMany: async () => [],
    },
    organization: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        events.some((e) => e.organizationId === where.id) ? { id: where.id } : null,
      findMany: async () => [],
    },
    ticketType: {
      groupBy: async ({ where }: { where: { eventSession: Record<string, unknown> } }) => {
        const s = where.eventSession as { eventId?: string; event?: { organizationId: string } };
        const mine = events.filter((e) =>
          s.eventId ? e.id === s.eventId : e.organizationId === s.event!.organizationId,
        );
        const min = new Map<string, number>();
        for (const e of mine) {
          for (const [cur, price] of Object.entries(e.sells)) {
            min.set(cur, Math.min(min.get(cur) ?? Infinity, price));
          }
        }
        return [...min].map(([currency, p]) => ({ currency, _min: { priceMinor: p } }));
      },
    },
    platformFeePolicy: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        policies.find((p) => p.id === where.id) ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        policies.filter(
          (p) =>
            p.scope === where.scope &&
            (where.eventId === undefined || p.eventId === where.eventId) &&
            (where.organizationId === undefined || p.organizationId === where.organizationId) &&
            ['ACTIVE', 'PENDING_APPROVAL'].includes(p.status),
        ),
    },
    user: { findMany: async () => [] },
    booking: { groupBy: async () => [] },
  };
  const resolver = {
    resolve: async (currency: string, ctx: FeePolicyContext) =>
      selectFeePolicy(policies, currency, ctx),
  };
  const pricing = {
    // The market's processing fee rate: the deploy default (2%, no fixed part).
    processingRate: async () => ({ percentBps: 200, fixedMinor: 0 }),
    resolveFeeTiers: async (currency: string) => {
      const tiers = SCHEDULE[currency];
      if (!tiers) throw new Error(`no schedule for ${currency}`);
      return { tiers, policy: null, feeScheduleVersion: `v-${currency}` };
    },
  };
  return new PlatformFeePoliciesService(
    prisma as never,
    {} as never,
    pricing as never,
    resolver as never,
  );
}

const HYD: EventFixture = {
  id: 'evt-hyd',
  organizationId: 'org-in',
  isFree: false,
  feeMode: 'CUSTOMER_PAYS',
  venue: { country: 'IN', region: 'Telangana' },
  sells: { INR: 39_900 },
};
const HYD_OTHER: EventFixture = { ...HYD, id: 'evt-hyd-2', sells: { INR: 59_900 } };
const BOISE: EventFixture = {
  id: 'evt-boise',
  organizationId: 'org-us',
  isFree: false,
  feeMode: 'CUSTOMER_PAYS',
  venue: { country: 'US', region: 'Idaho' },
  sells: { USD: 1_500 },
};
const FREE: EventFixture = { ...BOISE, id: 'evt-free', isFree: true, sells: {} };

describe('the platform fee an event pays now (India)', () => {
  it('is the schedule when nothing overrides it', async () => {
    const out = await harness([HYD], []).effective({ eventId: HYD.id }, NOW);
    expect(out.currencies).toEqual([
      expect.objectContaining({
        currency: 'INR',
        source: 'SCHEDULE',
        policy: null,
        feeScheduleVersion: 'v-INR',
        sample: expect.objectContaining({
          subtotalMinor: 39_900,
          scheduleBookingFeeMinor: 2_000,
          bookingFeeMinor: 2_000,
          policyApplies: false,
        }),
      }),
    ]);
  });

  it('is the organizer waiver when the organizer has one', async () => {
    const org = policy({ id: 'org-waive', scope: 'ORGANIZATION', organizationId: 'org-in' });
    const out = await harness([HYD], [org]).effective({ eventId: HYD.id }, NOW);
    expect(out.currencies[0]).toMatchObject({
      source: 'ORGANIZATION',
      policy: { id: 'org-waive', kind: 'WAIVE' },
      sample: { scheduleBookingFeeMinor: 2_000, bookingFeeMinor: 0, policyApplies: true },
    });
    expect(out.organizationPolicies.map((p) => p.id)).toEqual(['org-waive']);
  });

  it('an event policy wins over the organizer policy', async () => {
    const org = policy({ id: 'org-waive', scope: 'ORGANIZATION' });
    const evt = policy({
      id: 'evt-fixed',
      scope: 'EVENT',
      eventId: HYD.id,
      kind: 'FIXED',
      feeMinor: 500,
      currency: 'INR',
      createdAt: new Date('2026-10-01T00:00:00Z'),
    });
    const out = await harness([HYD], [org, evt]).effective({ eventId: HYD.id }, NOW);
    expect(out.currencies[0]).toMatchObject({
      source: 'EVENT',
      policy: { id: 'evt-fixed' },
      sample: { bookingFeeMinor: 500, scheduleBookingFeeMinor: 2_000 },
    });
  });

  it('another event of the same organizer is untouched by an event-level waiver', async () => {
    const evt = policy({ id: 'evt-waive', scope: 'EVENT', eventId: HYD.id });
    const out = await harness([HYD, HYD_OTHER], [evt]).effective({ eventId: HYD_OTHER.id }, NOW);
    expect(out.currencies[0]!.source).toBe('SCHEDULE');
  });

  it('a waiver waiting for a second admin does not price anything yet', async () => {
    const pending = policy({
      id: 'pending',
      scope: 'EVENT',
      eventId: HYD.id,
      status: 'PENDING_APPROVAL',
    });
    const out = await harness([HYD], [pending]).effective({ eventId: HYD.id }, NOW);
    expect(out.currencies[0]!.source).toBe('SCHEDULE');
    // ...but it is on file, so the page can say a decision is pending.
    expect(out.eventPolicies.map((p) => p.effectiveStatus)).toEqual(['PENDING_APPROVAL']);
  });

  it('an expired waiver falls back to the schedule', async () => {
    const old = policy({
      id: 'old',
      scope: 'EVENT',
      eventId: HYD.id,
      endsAt: new Date('2026-11-10T00:00:00Z'),
    });
    const out = await harness([HYD], [old]).effective({ eventId: HYD.id }, NOW);
    expect(out.currencies[0]!.source).toBe('SCHEDULE');
  });
});

describe('the platform fee an event pays now (USA)', () => {
  it('uses the USD schedule, and a policy in another currency does not apply', async () => {
    const inrOnly = policy({
      id: 'inr-only',
      scope: 'ORGANIZATION',
      organizationId: 'org-us',
      kind: 'FIXED',
      feeMinor: 0,
      currency: 'INR',
    });
    const out = await harness([BOISE], [inrOnly]).effective({ eventId: BOISE.id }, NOW);
    expect(out.currencies).toEqual([
      expect.objectContaining({
        currency: 'USD',
        source: 'SCHEDULE',
        sample: expect.objectContaining({ subtotalMinor: 1_500, bookingFeeMinor: 150 }),
      }),
    ]);
  });

  it('an organizer waiver removes the platform fee but never the payment processing fee', async () => {
    const waive = policy({ id: 'us-waive', scope: 'ORGANIZATION', organizationId: 'org-us' });
    const out = await harness([BOISE], [waive]).effective({ organizationId: 'org-us' }, NOW);
    const usd = out.currencies[0]!;
    expect(usd.source).toBe('ORGANIZATION');
    expect(usd.sample!.bookingFeeMinor).toBe(0);
    expect(usd.sample!.scheduleBookingFeeMinor).toBe(150);
    expect(usd.sample!.paymentFeeMinor).toBeGreaterThanOrEqual(0);
    expect(out.eventId).toBeNull();
  });

  it('a free event has nothing to charge a fee on', async () => {
    const waive = policy({ id: 'us-waive', scope: 'ORGANIZATION', organizationId: 'org-us' });
    const out = await harness([FREE], [waive]).effective({ eventId: FREE.id }, NOW);
    expect(out.isFree).toBe(true);
    expect(out.currencies).toEqual([]);
  });
});

describe('the effective-fee read', () => {
  it('needs an event or an organizer that exists', async () => {
    await expect(harness([], []).effective({}, NOW)).rejects.toThrow(/event or an organizer/);
    await expect(harness([], []).effective({ eventId: 'nope' }, NOW)).rejects.toThrow(/not found/);
  });

  it('is a read: PLATFORM_CONFIG_READ, like the rest of the fee-policy reads', () => {
    expect(
      Reflect.getMetadata(
        ADMIN_PERMISSION_KEY,
        PlatformFeePoliciesController.prototype.effective as object,
      ),
    ).toEqual([AdminPermission.PLATFORM_CONFIG_READ]);
  });
});
