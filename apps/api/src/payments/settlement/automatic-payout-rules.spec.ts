import {
  AUTOMATIC_PAYOUT_MAX_ATTEMPTS,
  shouldOptInAutomatically,
  automaticPayoutModeFor,
  nextAutomaticAttempt,
  organizerPayoutState,
  payoutSetupStatus,
  providerAccountVerified,
  standingPayoutCover,
} from './automatic-payout-rules';

const verified = {
  providerAccountId: 'acct_1',
  automaticPayoutsAt: new Date('2026-12-01'),
  onboardingStatus: 'ENABLED',
  payoutsEnabled: true,
};

describe('automaticPayoutModeFor', () => {
  const base = { enabled: true, provider: 'stripe', routeEnabled: false, account: verified };

  it('is AUTOMATIC only with the platform switch, an opt-in and a verified account', () => {
    expect(automaticPayoutModeFor(base)).toBe('AUTOMATIC');
    expect(automaticPayoutModeFor({ ...base, enabled: false })).toBe('MANUAL');
    expect(automaticPayoutModeFor({ ...base, account: null })).toBe('MANUAL');
    expect(
      automaticPayoutModeFor({ ...base, account: { ...verified, automaticPayoutsAt: null } }),
    ).toBe('MANUAL');
    expect(
      automaticPayoutModeFor({ ...base, account: { ...verified, payoutsEnabled: false } }),
    ).toBe('MANUAL');
    expect(
      automaticPayoutModeFor({ ...base, account: { ...verified, onboardingStatus: 'RESTRICTED' } }),
    ).toBe('MANUAL');
  });

  it('needs Route on for Razorpay, and never applies to other providers', () => {
    expect(automaticPayoutModeFor({ ...base, provider: 'razorpay' })).toBe('MANUAL');
    expect(automaticPayoutModeFor({ ...base, provider: 'razorpay', routeEnabled: true })).toBe(
      'AUTOMATIC',
    );
    expect(automaticPayoutModeFor({ ...base, provider: 'mock' })).toBe('MANUAL');
  });
});

describe('nextAutomaticAttempt', () => {
  const now = new Date('2026-12-17T00:00:00Z');
  it('backs off and stops at the limit', () => {
    expect(nextAutomaticAttempt(1, now)!.getTime() - now.getTime()).toBe(30 * 60_000);
    expect(nextAutomaticAttempt(2, now)!.getTime() - now.getTime()).toBe(60 * 60_000);
    expect(nextAutomaticAttempt(AUTOMATIC_PAYOUT_MAX_ATTEMPTS, now)).toBeNull();
  });
});

describe('standingPayoutCover', () => {
  const createdAt = new Date('2026-12-01');
  it('keeps the old conservative rule for manual settlements', () => {
    expect(standingPayoutCover({ eventId: 'e', payoutMode: 'MANUAL', createdAt })).toEqual([
      { eventId: 'e' },
      { allocations: { some: { eventId: 'e' } } },
      { eventId: null, allocatedFrom: null },
    ]);
  });
  it('for automatic, an org-wide payout blocks only if it could hold this event', () => {
    const cover = standingPayoutCover({ eventId: 'e', payoutMode: 'AUTOMATIC', createdAt });
    expect(cover).toContainEqual({ eventId: 'e' });
    expect(cover).toContainEqual({ allocations: { some: { eventId: 'e' } } });
    expect(cover).toContainEqual({
      eventId: null,
      allocatedFrom: null,
      createdAt: { gte: createdAt },
    });
    expect(cover).not.toContainEqual({ eventId: null });
  });
});

describe('providerAccountVerified / payoutSetupStatus', () => {
  it('maps provider states to the checklist statuses', () => {
    expect(payoutSetupStatus('stripe', null)).toBe('NOT_STARTED');
    expect(payoutSetupStatus('stripe', { ...verified, onboardingStatus: 'ONBOARDING' })).toBe(
      'IN_PROGRESS',
    );
    expect(payoutSetupStatus('stripe', { ...verified, onboardingStatus: 'RESTRICTED' })).toBe(
      'ACTION_REQUIRED',
    );
    expect(payoutSetupStatus('stripe', verified)).toBe('VERIFIED');
    // Stripe needs payouts enabled; a Razorpay linked account is verified once activated.
    expect(providerAccountVerified('stripe', { ...verified, payoutsEnabled: false })).toBe(false);
    expect(providerAccountVerified('razorpay', { ...verified, payoutsEnabled: false })).toBe(true);
  });
});

describe('organizerPayoutState', () => {
  const s = {
    payoutMode: 'AUTOMATIC',
    status: 'HELD',
    transferConfirmedAt: null as Date | null,
    nextAutoAttemptAt: null as Date | null,
    eventCancelled: false,
  };
  it('says PAID only when the provider confirmed', () => {
    expect(organizerPayoutState({ ...s, status: 'TRANSFERRED' })).toBe('PAYING');
    expect(
      organizerPayoutState({ ...s, status: 'TRANSFERRED', transferConfirmedAt: new Date() }),
    ).toBe('PAID');
  });
  it('covers the other states', () => {
    expect(organizerPayoutState({ ...s, payoutMode: 'MANUAL' })).toBe('MANUAL');
    expect(organizerPayoutState(s)).toBe('HELD');
    expect(organizerPayoutState({ ...s, status: 'BLOCKED' })).toBe('ON_HOLD_BY_ADMIN');
    expect(
      organizerPayoutState({ ...s, status: 'BLOCKED', blockedReason: 'Open payment dispute' }),
    ).toBe('DISPUTED');
    expect(organizerPayoutState({ ...s, status: 'FAILED', nextAutoAttemptAt: new Date() })).toBe(
      'RETRYING',
    );
    expect(organizerPayoutState({ ...s, status: 'FAILED' })).toBe('NEEDS_ATTENTION');
    expect(organizerPayoutState({ ...s, eventCancelled: true })).toBe('CANCELLED_EVENT');
  });
});

describe('shouldOptInAutomatically (default-on automatic payouts)', () => {
  const account = {
    providerAccountId: 'acct_1',
    onboardingStatus: 'ENABLED',
    payoutsEnabled: true,
    chargesEnabled: true,
    transfersActive: true as boolean | null,
    automaticPayoutsAt: null as Date | null,
    automaticPayoutsOffAt: null as Date | null,
  };
  const base = {
    enabled: true,
    routeEnabled: true,
    organizationStatus: 'APPROVED',
    provider: 'stripe',
    account,
  };
  it('switches on a verified, approved organizer', () => {
    expect(shouldOptInAutomatically(base)).toBe(true);
    expect(shouldOptInAutomatically({ ...base, provider: 'razorpay' })).toBe(true);
  });
  it('never when the switches are off, the org is not approved, or a Super Admin switched it off', () => {
    expect(shouldOptInAutomatically({ ...base, enabled: false })).toBe(false);
    expect(shouldOptInAutomatically({ ...base, organizationStatus: 'PENDING' })).toBe(false);
    expect(
      shouldOptInAutomatically({
        ...base,
        account: { ...account, automaticPayoutsOffAt: new Date() },
      }),
    ).toBe(false);
    expect(
      shouldOptInAutomatically({
        ...base,
        account: { ...account, automaticPayoutsAt: new Date() },
      }),
    ).toBe(false);
  });
  it('Stripe needs the transfers capability active; Razorpay needs Route on', () => {
    expect(
      shouldOptInAutomatically({ ...base, account: { ...account, transfersActive: null } }),
    ).toBe(false);
    expect(
      shouldOptInAutomatically({ ...base, account: { ...account, chargesEnabled: false } }),
    ).toBe(false);
    expect(shouldOptInAutomatically({ ...base, provider: 'razorpay', routeEnabled: false })).toBe(
      false,
    );
    expect(
      shouldOptInAutomatically({
        ...base,
        account: { ...account, onboardingStatus: 'RESTRICTED' },
      }),
    ).toBe(false);
  });
});
