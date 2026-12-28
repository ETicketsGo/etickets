import { OrganizationsService } from './organizations.service';

/**
 * The legal-identity review, through the service: every route that writes the identity, the
 * independent reviewer, and what approval does to bank accounts verified under the old one.
 */
const OWNER = { id: 'owner-1', email: 'owner@example.test', fullName: 'Owner', roles: [] } as never;
const STAFF_A = { id: 'staff-a', email: 'a@eticketsgo.test', fullName: 'A', roles: [] } as never;
const STAFF_B = { id: 'staff-b', email: 'b@eticketsgo.test', fullName: 'B', roles: [] } as never;

const APPROVED_COMPANY = {
  id: 'org-1',
  status: 'APPROVED',
  legalName: 'DeepTrics Software Solutions Pvt Ltd',
  legalEntityType: 'Private limited company',
  registeredCountry: 'India',
  taxRegistrationKind: 'Not GST registered',
  taxRegistrationNumber: null,
  legalIdentityStatus: 'APPROVED',
  approvedLegalName: 'DeepTrics Software Solutions Pvt Ltd',
  approvedLegalEntityType: 'Private limited company',
  approvedRegisteredCountry: 'India',
  approvedTaxRegistrationKind: 'Not GST registered',
  approvedTaxRegistrationNumber: null,
  legalIdentityApprovedAt: new Date('2026-11-09T23:09:36Z'),
  legalIdentityApprovedByUserId: 'super-1',
  legalIdentityChangedAt: null,
  legalIdentityChangedByUserId: null,
  legalIdentityReviewNote: null,
};

function setup(
  org: Record<string, unknown>,
  opts: { member?: boolean; roles?: string[]; userStatus?: string } = {},
) {
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const verifiedAccount = {
    id: 'acct-1',
    organizationId: 'org-1',
    currency: 'INR',
    holderName: 'Srinivasa Rao M',
    bankName: 'State Bank of India',
    bankCode: 'SBIN0013328',
    accountLast4: '6284',
    verifiedAt: new Date('2026-11-09T23:16:48Z'),
    version: 1,
  };
  const prisma: Record<string, unknown> = {
    organization: {
      findUnique: jest.fn().mockResolvedValue(org),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...org, ...data })),
    },
    organizationMember: { count: jest.fn().mockResolvedValue(opts.member ? 1 : 0) },
    // The approver's role, read from the database at decision time (admin/self-approval.ts).
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ roles: opts.roles ?? ['ADMIN'], status: opts.userStatus ?? 'ACTIVE' }),
    },
    organizerPayoutAccount: {
      findMany: jest.fn().mockResolvedValue([verifiedAccount]),
      update: jest.fn(async () => ({ ...verifiedAccount, verifiedAt: null, version: 2 })),
    },
    organizerPayoutAccountVersion: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({}),
    },
    // Razorpay Route linked account paused when the bank loses its verification.
    organizerPaymentAccount: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  prisma.$transaction = (fn: (tx: unknown) => unknown) => fn(prisma);
  const access = { assertMember: jest.fn().mockResolvedValue(undefined) };
  const service = new OrganizationsService(
    prisma as never,
    access as never,
    audit as never,
    { send: jest.fn() } as never,
    { get: () => undefined } as never,
  );
  return { service, prisma: prisma as Record<string, Record<string, jest.Mock>>, audit };
}

describe('changing an approved legal identity', () => {
  it('a company switching to "Individual" goes to review, and says which fields changed', async () => {
    const { service, prisma, audit } = setup(APPROVED_COMPANY);
    await service.updateLegalIdentity(OWNER, 'org-1', {
      legalName: 'Srinivasa Rao M',
      legalEntityType: 'Individual',
    } as never);
    expect(prisma.organization.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          legalName: 'Srinivasa Rao M',
          legalEntityType: 'Individual',
          legalIdentityStatus: 'PENDING_REVIEW',
          legalIdentityChangedByUserId: 'owner-1',
        }),
      }),
    );
    // The approved snapshot is NOT touched by the edit: it stays the company.
    const data = prisma.organization.update.mock.calls[0][0].data;
    expect(data.approvedLegalName).toBeUndefined();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          identityReview: expect.objectContaining({
            status: 'PENDING_REVIEW',
            changedCriticalFields: ['legalName', 'legalEntityType'],
          }),
        }),
      }),
    );
  });

  it('staff entering the change on the organizer’s behalf go through the same review', async () => {
    const { service, prisma } = setup(APPROVED_COMPANY);
    await service.adminUpdateLegalIdentity(STAFF_A, 'org-1', {
      legalEntityType: 'Individual',
    } as never);
    expect(prisma.organization.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          legalIdentityStatus: 'PENDING_REVIEW',
          legalIdentityChangedByUserId: 'staff-a',
        }),
      }),
    );
  });

  it('a contact or address change does not touch the identity review', async () => {
    const { service, prisma } = setup(APPROVED_COMPANY);
    await service.updateLegalIdentity(OWNER, 'org-1', { registeredCity: 'Hyderabad' } as never);
    const data = prisma.organization.update.mock.calls[0][0].data;
    expect(data.legalIdentityStatus).toBeUndefined();
  });
});

describe('reviewing a changed identity', () => {
  const PENDING = {
    ...APPROVED_COMPANY,
    legalName: 'Srinivasa Rao M',
    legalEntityType: 'Individual',
    legalIdentityStatus: 'PENDING_REVIEW',
    legalIdentityChangedByUserId: 'staff-a',
  };

  it('whoever made the change may not approve it', async () => {
    const { service, prisma, audit } = setup(PENDING);
    await expect(
      service.reviewLegalIdentity(STAFF_A, 'org-1', { decision: 'APPROVE' }),
    ).rejects.toMatchObject({ message: expect.stringMatching(/someone else/) });
    expect(prisma.organization.update).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ORGANIZATION_LEGAL_IDENTITY_REVIEW_REFUSED',
        metadata: expect.objectContaining({ reasonCode: 'SAME_PERSON' }),
      }),
    );
  });

  describe('the sole operator approving their own change (owner decision 2026-12-14)', () => {
    const REASON = 'Corrected the legal form after the organizer confirmed it by phone.';

    it('a Super Admin approves their own change with a confirmation and a reason', async () => {
      const { service, prisma, audit } = setup(PENDING, { roles: ['ADMIN', 'SUPER_ADMIN'] });
      const r = await service.reviewLegalIdentity(STAFF_A, 'org-1', {
        decision: 'APPROVE',
        selfApproval: true,
        reason: REASON,
      });
      expect(r).toEqual({ status: 'APPROVED', bankAccountsToReverify: ['acct-1'] });
      expect(prisma.organization.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            legalIdentityStatus: 'APPROVED',
            legalIdentityApprovedByUserId: 'staff-a',
          }),
        }),
      );
      // The bank details were not re-entered by anybody: the reset has no saver, so the same
      // operator can verify the account again instead of being locked out of it for good.
      expect(prisma.organizerPayoutAccount.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ verifiedAt: null, updatedByUserId: null }),
        }),
      );
      expect(prisma.organizerPayoutAccountVersion.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ savedByUserId: null }) }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ORGANIZATION_LEGAL_IDENTITY_APPROVED',
          actorUserId: 'staff-a',
          metadata: expect.objectContaining({ selfApproval: true, selfApprovalReason: REASON }),
        }),
      );
    });

    it('is never inferred: a Super Admin without the confirmation or a reason is told what is missing', async () => {
      const { service, prisma } = setup(PENDING, { roles: ['SUPER_ADMIN'] });
      await expect(
        service.reviewLegalIdentity(STAFF_A, 'org-1', { decision: 'APPROVE' }),
      ).rejects.toMatchObject({ details: { reason: 'SELF_APPROVAL_NOT_CONFIRMED' } });
      await expect(
        service.reviewLegalIdentity(STAFF_A, 'org-1', {
          decision: 'APPROVE',
          selfApproval: true,
          reason: 'too short',
        }),
      ).rejects.toMatchObject({ details: { reason: 'SELF_APPROVAL_NOT_CONFIRMED' } });
      expect(prisma.organization.update).not.toHaveBeenCalled();
    });

    it('an admin who is not a Super Admin still may not approve their own change', async () => {
      const { service, prisma } = setup(PENDING, { roles: ['ADMIN'] });
      await expect(
        service.reviewLegalIdentity(STAFF_A, 'org-1', {
          decision: 'APPROVE',
          selfApproval: true,
          reason: REASON,
        }),
      ).rejects.toMatchObject({ message: expect.stringMatching(/someone else/) });
      expect(prisma.organization.update).not.toHaveBeenCalled();
    });

    it('a suspended Super Admin may not', async () => {
      const { service, prisma } = setup(PENDING, {
        roles: ['SUPER_ADMIN'],
        userStatus: 'SUSPENDED',
      });
      await expect(
        service.reviewLegalIdentity(STAFF_A, 'org-1', {
          decision: 'APPROVE',
          selfApproval: true,
          reason: REASON,
        }),
      ).rejects.toMatchObject({ message: expect.stringMatching(/someone else/) });
      expect(prisma.organization.update).not.toHaveBeenCalled();
    });

    it('a Super Admin who made the change AND belongs to the organization may not', async () => {
      const { service, prisma } = setup(PENDING, { roles: ['SUPER_ADMIN'], member: true });
      await expect(
        service.reviewLegalIdentity(STAFF_A, 'org-1', {
          decision: 'APPROVE',
          selfApproval: true,
          reason: REASON,
        }),
      ).rejects.toMatchObject({ message: expect.stringMatching(/belong to this organization/) });
      expect(prisma.organization.update).not.toHaveBeenCalled();
    });

    it('a Super Admin who belongs to the organization may never approve it', async () => {
      const { service, prisma } = setup(
        { ...PENDING, legalIdentityChangedByUserId: 'owner-1' },
        { roles: ['SUPER_ADMIN'], member: true },
      );
      await expect(
        service.reviewLegalIdentity(STAFF_B, 'org-1', {
          decision: 'APPROVE',
          selfApproval: true,
          reason: REASON,
        }),
      ).rejects.toMatchObject({ message: expect.stringMatching(/belong to this organization/) });
      expect(prisma.organization.update).not.toHaveBeenCalled();
    });
  });

  it('a member of the organization may not approve it', async () => {
    const { service, prisma } = setup(PENDING, { member: true });
    await expect(
      service.reviewLegalIdentity(STAFF_B, 'org-1', { decision: 'APPROVE' }),
    ).rejects.toMatchObject({ message: expect.stringMatching(/belong to this organization/) });
    expect(prisma.organization.update).not.toHaveBeenCalled();
  });

  it('a Super Admin approving an organizer change resets the bank account with no saver, so they can verify it', async () => {
    const { service, prisma } = setup(PENDING, { roles: ['ADMIN', 'SUPER_ADMIN'] });
    await service.reviewLegalIdentity(STAFF_B, 'org-1', { decision: 'APPROVE', note: 'ok' });
    expect(prisma.organizerPayoutAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ verifiedAt: null, updatedByUserId: null }),
      }),
    );
  });

  it('independent approval writes the new snapshot and sends the bank account back for verification', async () => {
    const { service, prisma, audit } = setup(PENDING);
    const r = await service.reviewLegalIdentity(STAFF_B, 'org-1', {
      decision: 'APPROVE',
      note: 'ok',
    });
    expect(r).toEqual({ status: 'APPROVED', bankAccountsToReverify: ['acct-1'] });
    expect(prisma.organization.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          legalIdentityStatus: 'APPROVED',
          approvedLegalName: 'Srinivasa Rao M',
          approvedLegalEntityType: 'Individual',
          legalIdentityApprovedByUserId: 'staff-b',
        }),
      }),
    );
    // Verified under the old identity -> unverified, as a NEW version saved by the reviewer
    // (so an ordinary reviewer cannot also verify it); the old version stays in history.
    expect(prisma.organizerPayoutAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          verifiedAt: null,
          updatedByUserId: 'staff-b',
          version: { increment: 1 },
        }),
      }),
    );
    expect(prisma.organizerPayoutAccountVersion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          changedFields: ['legalIdentity'],
          savedByUserId: 'staff-b',
        }),
      }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'PAYOUT_ACCOUNT_REVERIFICATION_REQUIRED',
        entityId: 'acct-1',
      }),
    );
    // Razorpay keeps paying the bank it was given: automatic Route payouts pause until the
    // organizer sends the re-verified bank again.
    expect(prisma.organizerPaymentAccount.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        organizationId: 'org-1',
        provider: 'razorpay',
        accountSource: 'API',
      }),
      data: { onboardingStatus: 'RESTRICTED', payoutsEnabled: false, chargesEnabled: false },
    });
  });

  it('a tax-number-only change approves without sending the bank account back', async () => {
    const { service, prisma } = setup({
      ...APPROVED_COMPANY,
      taxRegistrationNumber: '36AAAAA0000A1Z5',
      legalIdentityStatus: 'PENDING_REVIEW',
      legalIdentityChangedByUserId: 'owner-1',
    });
    const r = await service.reviewLegalIdentity(STAFF_B, 'org-1', { decision: 'APPROVE' });
    expect(r.bankAccountsToReverify).toEqual([]);
    expect(prisma.organizerPayoutAccount.update).not.toHaveBeenCalled();
    expect(prisma.organizerPaymentAccount.updateMany).not.toHaveBeenCalled();
  });

  it('asking for changes keeps payouts on hold and leaves the bank account alone', async () => {
    const { service, prisma } = setup(PENDING);
    const r = await service.reviewLegalIdentity(STAFF_B, 'org-1', {
      decision: 'REQUEST_CHANGES',
      note: 'A private limited company is paid into its own current account.',
    });
    expect(r.status).toBe('CHANGES_REQUESTED');
    expect(prisma.organization.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ legalIdentityStatus: 'CHANGES_REQUESTED' }),
      }),
    );
    expect(prisma.organizerPayoutAccount.update).not.toHaveBeenCalled();
  });

  it('there must be a change waiting', async () => {
    const { service } = setup(APPROVED_COMPANY);
    await expect(
      service.reviewLegalIdentity(STAFF_B, 'org-1', { decision: 'APPROVE' }),
    ).rejects.toMatchObject({ message: expect.stringMatching(/no legal-identity change/) });
  });
});
