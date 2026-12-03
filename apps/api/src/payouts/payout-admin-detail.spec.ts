import { withSettledFunds } from './provider-funds.fixture';
import { PayoutsService } from './payouts.service';

/*
  One payout on its own admin page. It must carry the SAME hold the list shows (so the page never
  offers a "Mark paid" the list says is refused), name each booking it settles by reference, show
  the destination without the account number, and keep only readable facts from the audit trail.
*/

const INDIVIDUAL = {
  id: 'org1',
  legalIdentityStatus: 'APPROVED',
  approvedLegalName: 'Sana Rao',
  approvedLegalEntityType: 'Individual',
  legalName: 'Sana Rao',
  legalEntityType: 'Individual',
};

function make(
  over: { account?: Record<string, unknown> | null; status?: string; member?: boolean } = {},
) {
  const payoutRow = {
    id: 'po1',
    organizationId: 'org1',
    eventId: 'e1',
    currency: 'INR',
    grossMinor: 553500,
    bookingFeeMinor: 0,
    paymentFeeMinor: 11070,
    refundMinor: 0,
    netMinor: 553500,
    status: over.status ?? 'PENDING',
    organization: { name: 'Stitch & Spills!' },
  };
  const account =
    over.account === undefined
      ? {
          id: 'acc1',
          organizationId: 'org1',
          currency: 'INR',
          holderName: 'Sana Rao',
          bankName: 'HDFC Bank',
          bankCode: 'HDFC0000001',
          accountLast4: '8083',
          version: 2,
          verifiedAt: new Date('2026-11-25T03:32:00Z'),
          verificationMethod: 'BANK_STATEMENT',
          ownerConfirmedAt: new Date('2026-11-25T10:55:00Z'),
          ownerConfirmedVersion: 1,
          rejectedAt: null,
          disputedAt: null,
        }
      : over.account;
  const accountFindUnique = jest.fn().mockResolvedValue(account);
  const prisma = {
    payout: { findUnique: jest.fn().mockResolvedValue(payoutRow) },
    payoutAllocation: {
      findMany: jest.fn().mockResolvedValue([
        {
          bookingId: 'b1',
          eventId: 'e1',
          currency: 'INR',
          subtotalMinor: 24900,
          discountMinor: 0,
          organizerFeeMinor: 0,
          refundShareMinor: 0,
          bookingFeeMinor: 0,
          paymentFeeMinor: 498,
          allocatedNetMinor: 24900,
        },
      ]),
    },
    organizerPayoutAccount: {
      findUnique: accountFindUnique,
      findMany: jest.fn().mockResolvedValue(account ? [account] : []),
    },
    organization: { findMany: jest.fn().mockResolvedValue([INDIVIDUAL]) },
    organizationMember: { findMany: jest.fn().mockResolvedValue([]) },
    auditLog: {
      findMany: jest.fn().mockResolvedValue([
        {
          action: 'PAYOUT_GENERATED',
          createdAt: new Date('2026-12-06T10:00:00Z'),
          metadata: { netMinor: 553500, currency: 'INR', internal: { secret: 'x' } },
          actor: { email: 'owner@example.test' },
        },
        {
          action: 'PAYOUT_PAID',
          createdAt: new Date('2026-12-06T12:00:00Z'),
          metadata: { netMinor: 553500, currency: 'INR', paidReference: 'UTR777' },
          actor: { email: 'admin@example.test' },
        },
        {
          action: 'PAYOUT_PAID',
          createdAt: new Date('2026-12-06T11:00:00Z'),
          metadata: { outcome: 'REFUSED', reasonCode: 'DESTINATION_PENDING_VERIFICATION' },
          actor: { email: 'admin@example.test' },
        },
      ]),
    },
    booking: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'b1',
          reference: 'ETG-IND-2026-000101',
          confirmedAt: new Date('2026-11-25T10:20:00Z'),
          status: 'CONFIRMED',
          _count: { tickets: 1 },
        },
      ]),
    },
    event: { findMany: jest.fn().mockResolvedValue([{ id: 'e1', title: 'Stitch and Spills' }]) },
  };
  const assertMember = jest.fn(async () => {
    if (over.member === false) throw new Error('TENANT_FORBIDDEN');
  });
  const svc = new PayoutsService(
    withSettledFunds(prisma) as never,
    { assertMember } as never,
    {} as never,
    {} as never,
    { get: () => undefined } as never,
  );
  return { svc, accountFindUnique, prisma, assertMember };
}

describe('admin payout detail', () => {
  it('names each booking it settles by reference, with its event', async () => {
    const { svc } = make();
    const detail = await svc.adminGet('po1');
    expect(detail.eventTitle).toBe('Stitch and Spills');
    expect(detail.allocations).toEqual([
      expect.objectContaining({
        bookingReference: 'ETG-IND-2026-000101',
        eventTitle: 'Stitch and Spills',
        ticketCount: 1,
        subtotalMinor: 24900,
        paymentFeeMinor: 498,
        allocatedNetMinor: 24900,
      }),
    ]);
  });

  it('shows the destination masked, and whether the organizer confirmed THIS version', async () => {
    const { svc, accountFindUnique } = make();
    const detail = await svc.adminGet('po1');
    expect(accountFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId_currency: { organizationId: 'org1', currency: 'INR' } },
      }),
    );
    // Confirmed version 1, current version 2: a later save was not confirmed.
    expect(detail.destination).toEqual(
      expect.objectContaining({ accountLast4: '8083', confirmedByOrganizer: false }),
    );
    expect(JSON.stringify(detail.destination)).not.toMatch(/accountCipher|accountNumber/);
  });

  it('carries the same hold the list would show', async () => {
    const { svc } = make({ account: null });
    const detail = await svc.adminGet('po1');
    expect(detail.hold).toEqual(expect.objectContaining({ code: 'DESTINATION_NO_ACCOUNT' }));
    expect(detail.destination).toBeNull();
  });

  it('has no hold once paid', async () => {
    const { svc } = make({ status: 'PAID' });
    const detail = await svc.adminGet('po1');
    expect(detail.hold).toBeNull();
  });

  it('keeps only readable facts from the audit trail', async () => {
    const { svc } = make();
    const detail = await svc.adminGet('po1');
    expect(detail.history).toEqual([
      {
        action: 'PAYOUT_GENERATED',
        at: new Date('2026-12-06T10:00:00Z'),
        actorEmail: 'owner@example.test',
        details: { netMinor: 553500, currency: 'INR' },
      },
      {
        action: 'PAYOUT_PAID',
        at: new Date('2026-12-06T12:00:00Z'),
        actorEmail: 'admin@example.test',
        // The payment's bank reference, audited as paidReference, reaches the page.
        details: { reference: 'UTR777', netMinor: 553500, currency: 'INR' },
      },
      {
        action: 'PAYOUT_PAID',
        at: new Date('2026-12-06T11:00:00Z'),
        actorEmail: 'admin@example.test',
        // A refusal keeps its outcome, so the page never shows it as a payment.
        details: { outcome: 'REFUSED', reasonCode: 'DESTINATION_PENDING_VERIFICATION' },
      },
    ]);
  });

  it('refuses an unknown payout', async () => {
    const { svc } = make();
    (
      svc as unknown as { prisma: { payout: { findUnique: jest.Mock } } }
    ).prisma.payout.findUnique.mockResolvedValueOnce(null);
    await expect(svc.adminGet('missing')).rejects.toThrow('Payout not found.');
  });

  it('organizer statement: refused for another organization before any money is read', async () => {
    const { svc, prisma } = make({ member: false });
    await expect(svc.statementForOrg({ id: 'u2', roles: [] } as never, 'po1')).rejects.toThrow(
      'TENANT_FORBIDDEN',
    );
    expect(prisma.payoutAllocation.findMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
  });

  it('organizer statement: bookings and figures, no staff trail, no account number', async () => {
    const { svc, assertMember } = make();
    const st = await svc.statementForOrg({ id: 'u1', roles: [] } as never, 'po1');
    expect(assertMember).toHaveBeenCalledWith(expect.anything(), 'org1', expect.any(Array));
    expect(st.allocations[0]).toMatchObject({ bookingReference: 'ETG-IND-2026-000101' });
    expect(st.netMinor).toBe(553500);
    expect(st.destination).toEqual({ bankName: 'HDFC Bank', accountLast4: '8083' });
    const raw = JSON.stringify(st);
    expect(raw).not.toMatch(/history|actorEmail|owner@example|hold|bankCode|holderName/);
  });
});
