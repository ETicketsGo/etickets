import { OrganizationApplicationService } from './organization-application.service';
import { payoutSetupFromBankAccounts, payoutSetupStatus } from './payout-setup-status';

/**
 * The organizer application: registering is not applying, only a complete application can be
 * submitted, the admins hear about it once, and a reviewer's corrections name the item.
 */

const COMPLETE_INDIA = {
  id: 'org-1',
  name: 'Asha Events',
  status: 'PENDING',
  contactEmail: 'hello@asha.test',
  contactPhone: null,
  legalName: 'Asha Rao',
  legalEntityType: 'Individual',
  registeredCountry: 'India',
  registeredAddressLine1: '12 MG Road',
  registeredCity: 'Hyderabad',
  registeredRegion: 'Telangana',
  registeredPostalCode: '500001',
  financeContactEmail: null,
  grievanceOfficerName: 'Asha Rao',
  grievanceOfficerEmail: 'asha@asha.test',
  taxRegistrationKind: null,
  taxRegistrationNumber: null,
  logoUrl: null,
  description: null,
  legalIdentityStatus: 'UNREVIEWED',
  legalIdentityReviewNote: null,
  submittedForReviewAt: null as Date | null,
  reviewCorrections: null as unknown,
  correctionsRequestedAt: null as Date | null,
};

const owner = { id: 'user-1', roles: ['ORGANIZER_OWNER'], email: 'o@b.test' } as never;
const admin = { id: 'admin-1', roles: ['SUPER_ADMIN'], email: 'a@b.test' } as never;

function world(
  start: Record<string, unknown> = {},
  opts: { accounts?: unknown[]; paidTickets?: number } = {},
) {
  let org: Record<string, unknown> = { ...COMPLETE_INDIA, ...start };
  const audits: Record<string, unknown>[] = [];
  const adminNotes: { type: string; payload: Record<string, unknown>; key?: string }[] = [];
  const ownerNotes: { type: string; payload: Record<string, unknown> }[] = [];
  const prisma = {
    organization: {
      findUnique: async () => org,
      // The compare-and-set: only a PENDING, unsubmitted row is written.
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        if (org.status !== where.status || org.submittedForReviewAt !== null) return { count: 0 };
        org = { ...org, ...data };
        return { count: 1 };
      },
      update: async ({ data }: { data: Record<string, unknown> }) => {
        org = { ...org, ...data };
        return org;
      },
    },
    organizerPayoutAccount: { findMany: async () => opts.accounts ?? [] },
    ticketType: { count: async () => opts.paidTickets ?? 0 },
  } as never;
  const access = { assertMember: async () => undefined } as never;
  const audit = { record: async (e: Record<string, unknown>) => void audits.push(e) } as never;
  const audience = {
    notifyAdmins: async (
      type: string,
      payload: Record<string, unknown>,
      o: { intentKey?: string } = {},
    ) => {
      adminNotes.push({ type, payload, key: o.intentKey });
      return 1;
    },
    notifyOrganizationOwners: async (_id: string, type: string, payload: Record<string, unknown>) =>
      void ownerNotes.push({ type, payload }),
  } as never;
  const service = new OrganizationApplicationService(prisma, access, audit, audience, {
    get: (k: string) => (k === 'ORGANIZER_WEB_URL' ? 'https://org.test' : undefined),
  } as never);
  return { service, audits, adminNotes, ownerNotes, org: () => org };
}

describe('submitting an application', () => {
  it('refuses an incomplete application and notifies nobody', async () => {
    const w = world({ grievanceOfficerName: null, registeredAddressLine1: null });
    await expect(w.service.submit(owner, 'org-1')).rejects.toMatchObject({
      code: 'APPLICATION_INCOMPLETE',
      details: { missing: ['registered-address', 'grievance-officer'] },
    });
    expect(w.adminNotes).toEqual([]);
    expect(w.org().submittedForReviewAt).toBeNull();
  });

  it('accepts a complete one, marks it under review and notifies the admins once', async () => {
    const w = world();
    const result = await w.service.submit(owner, 'org-1');
    expect(result.stage).toBe('UNDER_REVIEW');
    expect(w.org().submittedForReviewAt).toBeInstanceOf(Date);
    expect(w.adminNotes).toHaveLength(1);
    expect(w.adminNotes[0].type).toBe('ORGANIZATION_REGISTERED');
    expect(w.audits.map((a) => a.action)).toEqual(['ORGANIZATION_APPLICATION_SUBMITTED']);

    // A second click, a second tab: same answer, no second notification.
    const again = await w.service.submit(owner, 'org-1');
    expect(again.stage).toBe('UNDER_REVIEW');
    expect(w.adminNotes).toHaveLength(1);
  });

  it('does not need a bank account or a tax number to submit (free events need neither)', async () => {
    const w = world();
    const app = await w.service.compute('org-1');
    expect(app.canSubmit).toBe(true);
    expect(app.items.find((i) => i.key === 'payout-setup')?.state).toBe('NOT_NEEDED');
  });

  it('marks payout setup required once the organizer has a paid ticket', async () => {
    const w = world({}, { paidTickets: 2 });
    const app = await w.service.compute('org-1');
    const payout = app.items.find((i) => i.key === 'payout-setup')!;
    expect(payout.requirement).toBe('PAID_SALES');
    expect(payout.state).toBe('MISSING');
    // Approval still does not wait for it.
    expect(app.canSubmit).toBe(true);
  });

  it('an approved organizer stays approved and cannot submit', async () => {
    const w = world({ status: 'APPROVED', registeredAddressLine1: null });
    const app = await w.service.compute('org-1');
    expect(app.stage).toBe('APPROVED');
    await expect(w.service.submit(owner, 'org-1')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(w.adminNotes).toEqual([]);
  });
});

describe('asking for corrections', () => {
  it('names the items, sends the application back and tells the owners with a link', async () => {
    const w = world({ submittedForReviewAt: new Date() });
    const app = await w.service.requestCorrections(admin, 'org-1', [
      { key: 'registered-address', note: 'Add your flat number' },
    ]);
    expect(app.stage).toBe('ACTION_REQUIRED');
    expect(app.items.find((i) => i.key === 'registered-address')).toMatchObject({
      state: 'NEEDS_CORRECTION',
      note: 'Add your flat number',
    });
    expect(w.ownerNotes).toHaveLength(1);
    expect(w.ownerNotes[0].type).toBe('ORGANIZATION_CHANGES_REQUESTED');
    expect(w.ownerNotes[0].payload.corrections).toBe('Your address: Add your flat number.');
    expect(w.ownerNotes[0].payload.link).toBe('https://org.test/organizer/onboarding');
  });

  it('resubmitting after corrections notifies the admins again, once', async () => {
    const w = world({ submittedForReviewAt: new Date() });
    await w.service.requestCorrections(admin, 'org-1', [
      { key: 'other', note: 'Use your ID name' },
    ]);
    await w.service.submit(owner, 'org-1');
    await w.service.submit(owner, 'org-1');
    expect(w.adminNotes).toHaveLength(1);
    expect(w.audits.at(-1)?.metadata).toMatchObject({ resubmission: true });
  });

  it('is refused for an approved organizer', async () => {
    const w = world({ status: 'APPROVED' });
    await expect(
      w.service.requestCorrections(admin, 'org-1', [{ key: 'other', note: 'x' }]),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('payout setup status (the one pluggable function)', () => {
  const base = {
    bankName: 'HDFC Bank',
    accountLast4: '4321',
    verifiedAt: null,
    rejectedAt: null,
    rejectionReason: null,
  };
  it('reads verified, waiting, rejected and none', () => {
    expect(payoutSetupFromBankAccounts([]).state).toBe('NOT_STARTED');
    expect(payoutSetupFromBankAccounts([base]).state).toBe('PENDING_VERIFICATION');
    expect(
      payoutSetupFromBankAccounts([
        { ...base, rejectedAt: new Date(), rejectionReason: 'No match' },
      ]),
    ).toMatchObject({ state: 'NEEDS_CORRECTION', note: 'No match' });
    expect(payoutSetupFromBankAccounts([{ ...base, verifiedAt: new Date() }]).state).toBe(
      'VERIFIED',
    );
  });
});

describe('payout setup with automatic provider payouts', () => {
  const bank = (over: Partial<Parameters<typeof payoutSetupStatus>[0][number]> = {}) => ({
    bankName: 'HDFC Bank',
    accountLast4: '4321',
    verifiedAt: null,
    rejectedAt: null,
    rejectionReason: null,
    ...over,
  });

  it('keeps the bank-account rule when no provider pays automatically', () => {
    expect(payoutSetupStatus([], []).state).toBe('NOT_STARTED');
    expect(payoutSetupStatus([bank()], []).state).toBe('PENDING_VERIFICATION');
  });

  it('a provider that pays automatically counts as verified payout setup', () => {
    const s = payoutSetupStatus([], [{ provider: 'stripe' }]);
    expect(s.state).toBe('VERIFIED');
    expect(s.summary).toBe('Paid automatically through Stripe');
    expect(s.automatic).toBe(true);
  });

  it('a verified bank account is still reported as the bank account', () => {
    const s = payoutSetupStatus([bank({ verifiedAt: new Date() })], [{ provider: 'razorpay' }]);
    expect(s.summary).toBe('HDFC Bank ending 4321, verified');
  });
});
