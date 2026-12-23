import { Prisma } from '@prisma/client';
import { PaymentModelRequestsService, NOT_SWITCHED_ON } from './payment-model-requests.service';
import {
  DEFAULT_MIN_COMPLETED_EVENTS,
  marketProvider,
  minCompletedEventsSetting,
  paymentModelEligibility,
  type EligibilityFacts,
} from './payment-model-eligibility';

/*
  Organizer payment model requests: the rules of asking and deciding. Nothing here can move money
  (payment-model-no-money-effect.spec.ts proves no money code reads the table at all).
*/

const verifiedRazorpay = {
  provider: 'razorpay',
  providerAccountId: 'acc_test',
  onboardingStatus: 'ENABLED',
  payoutsEnabled: false,
};
const facts = (over: Partial<EligibilityFacts> = {}): EligibilityFacts => ({
  organizationStatus: 'APPROVED',
  registeredCountry: 'IN',
  accounts: [verifiedRazorpay],
  openDisputes: 0,
  completedEvents: 3,
  minCompletedEvents: 3,
  ...over,
});

describe('payment model eligibility (pure)', () => {
  it('is eligible when every check holds', () => {
    const e = paymentModelEligibility(facts());
    expect(e.eligible).toBe(true);
    expect(e.provider).toBe('razorpay');
    expect(e.checks.every((c) => c.ok)).toBe(true);
  });

  it.each([
    ['not approved', { organizationStatus: 'PENDING' }, 'ORGANIZATION_APPROVED'],
    ['no provider account', { accounts: [] }, 'PROVIDER_ACCOUNT_VERIFIED'],
    [
      'account not activated',
      { accounts: [{ ...verifiedRazorpay, onboardingStatus: 'PENDING' }] },
      'PROVIDER_ACCOUNT_VERIFIED',
    ],
    [
      'account of the wrong market',
      { accounts: [{ ...verifiedRazorpay, provider: 'stripe', payoutsEnabled: true }] },
      'PROVIDER_ACCOUNT_VERIFIED',
    ],
    ['a market with no provider', { registeredCountry: 'GB' }, 'PROVIDER_ACCOUNT_VERIFIED'],
    ['an open dispute', { openDisputes: 1 }, 'NO_OPEN_DISPUTE'],
    ['too few completed events', { completedEvents: 2 }, 'COMPLETED_EVENTS'],
  ])('is not eligible with %s', (_name, over, failing) => {
    const e = paymentModelEligibility(facts(over as Partial<EligibilityFacts>));
    expect(e.eligible).toBe(false);
    expect(e.checks.filter((c) => !c.ok).map((c) => c.code)).toEqual([failing]);
  });

  it('says what is missing for Razorpay: automatic payouts, not the bank account', () => {
    const e = paymentModelEligibility(facts({ accounts: [] }));
    const label = e.checks.find((c) => c.code === 'PROVIDER_ACCOUNT_VERIFIED')!.label;
    expect(label).toMatch(/Automatic payouts through Razorpay are not set up yet/);
    expect(label).toMatch(/bank account alone is not enough/);
    expect(label).toMatch(/Set up automatic payouts/);
    expect(label).not.toMatch(/must be set up and verified/);
    expect(label).toMatch(/^[\x20-\x7E]+$/);
  });

  it('a US organizer needs a Stripe account with payouts enabled', () => {
    const stripe = {
      provider: 'stripe',
      providerAccountId: 'acct_test',
      onboardingStatus: 'ENABLED',
      payoutsEnabled: false,
    };
    expect(
      paymentModelEligibility(facts({ registeredCountry: 'US', accounts: [stripe] })).eligible,
    ).toBe(false);
    expect(
      paymentModelEligibility(
        facts({ registeredCountry: 'US', accounts: [{ ...stripe, payoutsEnabled: true }] }),
      ).eligible,
    ).toBe(true);
  });

  it('maps markets to providers: India Razorpay, USA Stripe, others none', () => {
    expect(marketProvider('India')).toBe('razorpay');
    expect(marketProvider('in')).toBe('razorpay');
    expect(marketProvider('US')).toBe('stripe');
    expect(marketProvider('United States')).toBe('stripe');
    expect(marketProvider('CA')).toBeNull();
    expect(marketProvider(null)).toBeNull();
  });

  it('the completed-events setting defaults to 3 and ignores nonsense', () => {
    expect(DEFAULT_MIN_COMPLETED_EVENTS).toBe(3);
    expect(minCompletedEventsSetting(undefined)).toBe(3);
    expect(minCompletedEventsSetting('')).toBe(3);
    expect(minCompletedEventsSetting('abc')).toBe(3);
    expect(minCompletedEventsSetting('-1')).toBe(3);
    expect(minCompletedEventsSetting('2.5')).toBe(3);
    expect(minCompletedEventsSetting('5')).toBe(5);
    expect(minCompletedEventsSetting('0')).toBe(0);
  });
});

function setup(
  opts: {
    env?: Record<string, string>;
    superAdmin?: boolean;
    completedEvents?: number;
    createError?: unknown;
    updateCount?: number;
  } = {},
) {
  const row = {
    id: 'req-1',
    kind: 'EARLIER_PAYOUTS',
    status: 'PENDING',
    reason: 'We run monthly shows and need cash flow.',
    requestedAt: new Date(),
    decidedAt: null,
    decisionReason: null,
    withdrawnAt: null,
  };
  const prisma = {
    organization: {
      findUnique: jest.fn().mockResolvedValue({ status: 'APPROVED', registeredCountry: 'IN' }),
    },
    organizerPaymentAccount: { findMany: jest.fn().mockResolvedValue([verifiedRazorpay]) },
    dispute: { count: jest.fn().mockResolvedValue(0) },
    event: { count: jest.fn().mockResolvedValue(opts.completedEvents ?? 3) },
    user: {
      findUnique: jest.fn().mockResolvedValue({
        status: 'ACTIVE',
        roles: opts.superAdmin === false ? ['ADMIN'] : ['SUPER_ADMIN'],
      }),
    },
    paymentModelRequest: {
      findMany: jest.fn().mockResolvedValue([row]),
      count: jest.fn().mockResolvedValue(0),
      create: opts.createError
        ? jest.fn().mockRejectedValue(opts.createError)
        : jest.fn().mockResolvedValue(row),
      updateMany: jest.fn().mockResolvedValue({ count: opts.updateCount ?? 1 }),
      findUnique: jest.fn().mockResolvedValue({ organizationId: 'org-1', kind: 'EARLIER_PAYOUTS' }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ ...row, status: 'APPROVED' }),
    },
  };
  (prisma as Record<string, unknown>).$transaction = jest.fn(async (fn: (tx: unknown) => unknown) =>
    fn(prisma),
  );
  const access = { assertMember: jest.fn().mockResolvedValue(undefined) };
  const audit = {
    record: jest.fn().mockResolvedValue(undefined),
    recordInTransaction: jest.fn().mockResolvedValue(undefined),
  };
  const env = opts.env ?? { ORGANIZER_PAYMENT_MODEL_REQUESTS_ENABLED: 'true' };
  const config = { get: jest.fn((k: string) => env[k]) };
  const service = new PaymentModelRequestsService(
    prisma as never,
    access as never,
    audit as never,
    config as never,
  );
  return { service, prisma, access, audit };
}

const owner = { id: 'u-owner', roles: ['ORGANIZER_OWNER'] } as never;
const admin = { id: 'u-admin', roles: ['SUPER_ADMIN'] } as never;
const ask = { kind: 'EARLIER_PAYOUTS' as const, reason: 'We run monthly shows and need cash.' };

describe('the feature flag (ORGANIZER_PAYMENT_MODEL_REQUESTS_ENABLED)', () => {
  it('is off when unconfigured: the view shows only the standard model', async () => {
    const { service, prisma } = setup({ env: {} });
    expect(service.enabled()).toBe(false);
    const view = await service.organizerView(owner, 'org-1');
    expect(view).toEqual({
      enabled: false,
      currentModel: expect.objectContaining({ label: 'Paid after your event (standard)' }),
    });
    expect(prisma.paymentModelRequest.findMany).not.toHaveBeenCalled();
  });

  it('is off for anything but "true"', () => {
    for (const v of ['false', '1', 'yes', 'TRUE ']) {
      expect(
        setup({ env: { ORGANIZER_PAYMENT_MODEL_REQUESTS_ENABLED: v } }).service.enabled(),
      ).toBe(false);
    }
  });

  it('off, nobody can request, withdraw or decide', async () => {
    const { service, prisma } = setup({ env: {} });
    await expect(service.request(owner, 'org-1', ask)).rejects.toThrow(/not available/);
    await expect(service.withdraw(owner, 'org-1', 'req-1')).rejects.toThrow(/not available/);
    await expect(service.decide(admin, 'req-1', 'APPROVED', 'Pilot organizer')).rejects.toThrow(
      /not available/,
    );
    expect(prisma.paymentModelRequest.create).not.toHaveBeenCalled();
    expect(prisma.paymentModelRequest.updateMany).not.toHaveBeenCalled();
  });

  it('the minimum completed events defaults to 3 when unconfigured', () => {
    expect(setup().service.minCompletedEvents()).toBe(3);
    expect(
      setup({
        env: {
          ORGANIZER_PAYMENT_MODEL_REQUESTS_ENABLED: 'true',
          ORGANIZER_PAYMENT_MODEL_MIN_COMPLETED_EVENTS: '5',
        },
      }).service.minCompletedEvents(),
    ).toBe(5);
  });
});

describe('organizer requests', () => {
  it('the current model is always the standard one, even with an approved request', async () => {
    const { service, prisma } = setup();
    prisma.paymentModelRequest.findMany.mockResolvedValue([
      {
        id: 'r',
        kind: 'DIRECT_COLLECTION',
        status: 'APPROVED',
        reason: 'x',
        requestedAt: new Date(),
        decidedAt: new Date(),
        decisionReason: 'ok for a pilot',
        withdrawnAt: null,
      },
    ]);
    const view = await service.organizerView(owner, 'org-1');
    expect(view.currentModel.code).toBe('STANDARD');
    expect(view.enabled && view.requests[0].statusText).toBe(NOT_SWITCHED_ON);
    expect(NOT_SWITCHED_ON).toBe(
      'Approved - not switched on yet. We switch it on after testing with your payment provider.',
    );
  });

  it('is checked on the server: an ineligible organizer is refused', async () => {
    const { service, prisma } = setup({ completedEvents: 1 });
    await expect(service.request(owner, 'org-1', ask)).rejects.toThrow(
      /1 of 3 completed events needed/,
    );
    expect(prisma.paymentModelRequest.create).not.toHaveBeenCalled();
  });

  it('only owners may ask (managers may look)', async () => {
    const { service, access } = setup();
    await service.request(owner, 'org-1', ask);
    expect(access.assertMember).toHaveBeenCalledWith(owner, 'org-1', ['ORGANIZER_OWNER']);
    await service.organizerView(owner, 'org-1');
    expect(access.assertMember).toHaveBeenLastCalledWith(owner, 'org-1', [
      'ORGANIZER_OWNER',
      'ORGANIZER_MANAGER',
    ]);
  });

  it('writes one open request, keyed to the organization, and audits it', async () => {
    const { service, prisma, audit } = setup();
    await service.request(owner, 'org-1', ask);
    expect(prisma.paymentModelRequest.create.mock.calls[0][0].data).toMatchObject({
      organizationId: 'org-1',
      kind: 'EARLIER_PAYOUTS',
      openKey: 'org-1',
      requestedById: 'u-owner',
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'PAYMENT_MODEL_REQUESTED', organizationId: 'org-1' }),
    );
  });

  it('a second open request is refused', async () => {
    const dup = new Prisma.PrismaClientKnownRequestError('unique', {
      code: 'P2002',
      clientVersion: 'test',
    });
    const { service } = setup({ createError: dup });
    await expect(service.request(owner, 'org-1', ask)).rejects.toThrow(/already have a request/);
  });

  it('asking again for a model already approved is refused', async () => {
    const { service, prisma } = setup();
    prisma.paymentModelRequest.count.mockResolvedValue(1);
    await expect(service.request(owner, 'org-1', ask)).rejects.toThrow(/already approved/);
    expect(prisma.paymentModelRequest.create).not.toHaveBeenCalled();
  });

  it('withdraw frees the open slot, only for this organization and an open request', async () => {
    const { service, prisma, audit } = setup();
    await service.withdraw(owner, 'org-1', 'req-1');
    expect(audit.recordInTransaction).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ action: 'PAYMENT_MODEL_REQUEST_WITHDRAWN' }),
    );
    expect(prisma.paymentModelRequest.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 'req-1', organizationId: 'org-1', status: { in: ['PENDING', 'APPROVED'] } },
      data: { status: 'WITHDRAWN', openKey: null, withdrawnById: 'u-owner' },
    });
  });

  it('withdrawing nothing open is a 404', async () => {
    const { service } = setup({ updateCount: 0 });
    await expect(service.withdraw(owner, 'org-1', 'req-1')).rejects.toThrow(/no open request/);
  });
});

describe('Super Admin decisions', () => {
  it('needs an active Super Admin by the database', async () => {
    const { service, prisma } = setup({ superAdmin: false });
    await expect(service.decide(admin, 'req-1', 'APPROVED', 'Trusted pilot')).rejects.toThrow(
      /Only an active Super Admin/,
    );
    expect(prisma.paymentModelRequest.updateMany).not.toHaveBeenCalled();
  });

  it('needs a reason of at least 10 characters, for approve and reject', async () => {
    const { service } = setup();
    await expect(service.decide(admin, 'req-1', 'APPROVED', '  ok  ')).rejects.toThrow(
      /at least 10/,
    );
    await expect(service.decide(admin, 'req-1', 'REJECTED', '')).rejects.toThrow(/at least 10/);
  });

  it('approval records the decision only, conditional on PENDING, and audits switchedOn: false', async () => {
    const { service, prisma, audit } = setup();
    const res = await service.decide(admin, 'req-1', 'APPROVED', 'Trusted pilot organizer');
    expect(prisma.paymentModelRequest.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 'req-1', status: 'PENDING' },
      data: { status: 'APPROVED', openKey: null, decidedById: 'u-admin' },
    });
    // In the same transaction as the status change.
    expect(audit.record).not.toHaveBeenCalled();
    expect(audit.recordInTransaction).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        action: 'PAYMENT_MODEL_APPROVED',
        metadata: expect.objectContaining({ switchedOn: false }),
      }),
    );
    expect(res.statusText).toBe(NOT_SWITCHED_ON);
  });

  it('a request already decided or withdrawn cannot be decided again', async () => {
    const { service } = setup({ updateCount: 0 });
    await expect(service.decide(admin, 'req-1', 'REJECTED', 'Not enough history')).rejects.toThrow(
      /already been decided/,
    );
  });
});

describe('eligibility as the server counts it', () => {
  it('counts only completed events that sold (confirmed, paid bookings)', async () => {
    const { service, prisma } = setup();
    await service.eligibility('org-1');
    const where = prisma.event.count.mock.calls[0][0].where;
    expect(where).toMatchObject({
      organizationId: 'org-1',
      cancelledAt: null,
      testMarkedAt: null,
      bookings: {
        some: {
          status: { in: ['CONFIRMED', 'PARTIALLY_REFUNDED'] },
          totalMinor: { gt: 0 },
          payment: { status: { in: ['SUCCEEDED', 'PARTIALLY_REFUNDED'] } },
        },
      },
    });
  });

  it('sees disputes through the payment when the dispute row names no organization', async () => {
    const { service, prisma } = setup();
    await service.eligibility('org-1');
    expect(prisma.dispute.count.mock.calls[0][0].where).toEqual({
      status: { in: ['NEEDS_RESPONSE', 'UNDER_REVIEW'] },
      OR: [{ organizationId: 'org-1' }, { payment: { booking: { organizationId: 'org-1' } } }],
    });
  });
});
