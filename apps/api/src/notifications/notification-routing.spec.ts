import { AdminPermission, NotificationType } from '@eticketsgo/shared-types';
import { staffHolding } from './admin-audience.service';
import { channelsFor } from './policy/notification-policy';
import { dedupeKeyFor } from './policy/dedupe-key';
import { emailPanel } from './templates/email-panels';
import { SettlementService } from '../payments/settlement/settlement.service';
import { DisputeService } from '../payments/dispute/dispute.service';

/*
  Who receives the four notices that never reached a mailbox before 2026-12 (EMAIL-1, EMAIL-2),
  and the refund email that now says the booking ended (EMAIL-3).

  The rule under test: an email goes to a named address, and a money or security notice goes
  only to the staff whose duties let them act on it - never to every admin.
*/

type Staff = {
  id: string;
  email: string;
  roles: string[];
  adminGrants: { permission: string }[];
};

const STAFF: Staff[] = [
  { id: 'u_owner', email: 'owner@etg.test', roles: ['SUPER_ADMIN'], adminGrants: [] },
  {
    id: 'u_payouts',
    email: 'payouts@etg.test',
    roles: ['ADMIN'],
    adminGrants: [{ permission: 'PAYOUT_MANAGE' }, { permission: 'PAYOUT_EXECUTE' }],
  },
  {
    id: 'u_finance',
    email: 'finance@etg.test',
    roles: ['ADMIN'],
    adminGrants: [{ permission: 'FINANCE_READ' }],
  },
  { id: 'u_crm', email: 'crm@etg.test', roles: ['ADMIN'], adminGrants: [{ permission: 'CRM' }] },
  { id: 'u_bare', email: 'bare@etg.test', roles: ['ADMIN'], adminGrants: [] },
];

function prismaWith(staff: Staff[]) {
  return {
    user: { findMany: jest.fn().mockResolvedValue(staff) },
  };
}

function recorder() {
  const sent: Record<string, unknown>[] = [];
  return {
    sent,
    send: jest.fn(async (input: Record<string, unknown>) => {
      sent.push(input);
    }),
    sendCritical: jest.fn(async (_tx: unknown, input: Record<string, unknown>) => {
      sent.push(input);
    }),
  };
}

describe('staffHolding', () => {
  it('asks only for active admins and super admins', async () => {
    const prisma = prismaWith([]);
    await staffHolding(prisma as never, [AdminPermission.FINANCE_READ]);
    const where = prisma.user.findMany.mock.calls[0][0].where;
    expect(where.status).toBe('ACTIVE');
    expect(where.OR).toEqual([{ roles: { has: 'ADMIN' } }, { roles: { has: 'SUPER_ADMIN' } }]);
  });

  it('keeps the staff holding every duty asked for; a super admin holds them all', async () => {
    const got = await staffHolding(prismaWith(STAFF) as never, [AdminPermission.PAYOUT_MANAGE]);
    expect(got.map((s) => s.id).sort()).toEqual(['u_owner', 'u_payouts']);
    expect(got.find((s) => s.id === 'u_payouts')?.email).toBe('payouts@etg.test');
  });
});

describe('TRANSFER_FAILED and SETTLEMENT_RELEASED (settlement service)', () => {
  function service(staff: Staff[], members: unknown[] = []) {
    const prisma = {
      ...prismaWith(staff),
      organizationMember: { findMany: jest.fn().mockResolvedValue(members) },
    };
    const notifications = recorder();
    const svc = new SettlementService(
      prisma as never,
      {} as never,
      notifications as never,
      { get: () => undefined } as never,
      {} as never,
    );
    return { svc, prisma, notifications };
  }

  it('tells the staff who can approve and release it, by address, and nobody else', async () => {
    // A PAYOUT_MANAGE-only account cannot approve or release (both permissions are required).
    const manageOnly = {
      id: 'u_manage',
      email: 'manage@etg.test',
      roles: ['ADMIN'],
      adminGrants: [{ permission: 'PAYOUT_MANAGE' }],
    };
    const { svc, notifications } = service([...STAFF, manageOnly]);
    await (svc as unknown as { notifyAdmins(p: object): Promise<void> }).notifyAdmins({
      type: NotificationType.TRANSFER_FAILED,
      settlementId: 's_1',
    });
    expect(notifications.sent.map((n) => [n.userId, n.toEmail])).toEqual([
      ['u_owner', 'owner@etg.test'],
      ['u_payouts', 'payouts@etg.test'],
    ]);
    for (const n of notifications.sent) {
      expect(n.type).toBe(NotificationType.TRANSFER_FAILED);
      expect(n.channels).toEqual(['in_app', 'email']);
    }
  });

  it('a failed staff lookup sends nothing and does not throw', async () => {
    const { svc, prisma, notifications } = service(STAFF);
    prisma.user.findMany.mockRejectedValueOnce(new Error('db down'));
    await expect(
      (svc as unknown as { notifyAdmins(p: object): Promise<void> }).notifyAdmins({
        type: NotificationType.TRANSFER_FAILED,
      }),
    ).resolves.toBeUndefined();
    expect(notifications.sent).toEqual([]);
  });

  it("gives each active owner's address to the settlement-released notice", async () => {
    const { svc, prisma, notifications } = service(
      [],
      [
        { userId: 'o_1', user: { email: 'one@org.test' } },
        { userId: 'o_2', user: { email: 'two@org.test' } },
      ],
    );
    await (
      svc as unknown as {
        notifyOrganizerInTransaction(tx: unknown, org: string, p: object): Promise<void>;
      }
    ).notifyOrganizerInTransaction(prisma, 'org_1', {
      type: NotificationType.SETTLEMENT_RELEASED,
      settlementId: 's_1',
    });
    const query = prisma.organizationMember.findMany.mock.calls[0][0];
    expect(query.where).toEqual({
      organizationId: 'org_1',
      role: 'ORGANIZER_OWNER',
      status: 'ACTIVE',
    });
    expect(notifications.sendCritical).toHaveBeenCalledTimes(2);
    expect(notifications.sent.map((n) => [n.userId, n.toEmail])).toEqual([
      ['o_1', 'one@org.test'],
      ['o_2', 'two@org.test'],
    ]);
  });
});

describe('PAYMENT_DISPUTE_OPENED (dispute service)', () => {
  it('tells the staff who can open the dispute queue, by address, and nobody else', async () => {
    const notifications = recorder();
    const svc = new DisputeService(
      prismaWith(STAFF) as never,
      {} as never,
      notifications as never,
      {} as never,
    );
    const facts = {
      disputeId: 'd_1',
      organizationId: 'org_1',
      bookingId: null,
      amountMinor: 5000,
      currency: 'USD',
      reason: 'fraudulent',
    };
    await (
      svc as unknown as {
        notifyAdmins(type: NotificationType, facts: Record<string, unknown>): Promise<void>;
      }
    ).notifyAdmins(NotificationType.PAYMENT_DISPUTE_OPENED, facts);
    expect(notifications.sent.map((n) => [n.userId, n.toEmail])).toEqual([
      ['u_owner', 'owner@etg.test'],
      ['u_finance', 'finance@etg.test'],
    ]);
    expect(notifications.sent[0].payload).toEqual(facts);
  });
});

describe('SHARE_VIEWED', () => {
  it('is inbox and push only: no email for a first view of a shared ticket', () => {
    expect(channelsFor(NotificationType.SHARE_VIEWED)).toEqual(['in_app', 'push']);
  });
});

describe('REFUND_COMPLETED when the refund ended the booking (EMAIL-3)', () => {
  const base = {
    stage: 'completed',
    reference: 'ETG-7Q4K9',
    amountMinor: 50000,
    currency: 'INR',
    eventTitle: 'Sunburn Arena',
  };

  it('says the booking is now cancelled, in the one refund email', () => {
    const panel = emailPanel(NotificationType.REFUND_COMPLETED, 'en', {
      ...base,
      bookingEnded: true,
    })!;
    expect(panel.paragraphs.join(' ')).toContain('Your booking is now cancelled');
    expect(panel.rows.map((r) => r.value)).toContain('Sunburn Arena');
  });

  it('says nothing about cancellation for a partial refund', () => {
    const panel = emailPanel(NotificationType.REFUND_COMPLETED, 'en', {
      ...base,
      bookingEnded: false,
    })!;
    expect(panel.paragraphs.join(' ')).not.toContain('cancelled');
  });
});

describe('dispute notices are sent once per dispute (the provider repeats its webhooks)', () => {
  const key = (type: NotificationType, payload: Record<string, unknown>) =>
    dedupeKeyFor({ type, channel: 'email', recipientRef: 'usr_fin', payload });

  it('a repeated "open" for one dispute has the same key, another dispute does not', () => {
    const a = key(NotificationType.PAYMENT_DISPUTE_OPENED, {
      disputeId: 'dp_1',
      stage: 'CHARGEBACK',
      amountMinor: 1,
    });
    const inquiry = key(NotificationType.PAYMENT_DISPUTE_OPENED, {
      disputeId: 'dp_1',
      stage: 'INQUIRY',
    });
    // An inquiry that escalates to a chargeback is a new notice, not a repeat.
    expect(inquiry).not.toBeNull();
    expect(inquiry).not.toBe(a);
    const again = key(NotificationType.PAYMENT_DISPUTE_OPENED, {
      disputeId: 'dp_1',
      stage: 'CHARGEBACK',
      amountMinor: 2,
    });
    const other = key(NotificationType.PAYMENT_DISPUTE_OPENED, {
      disputeId: 'dp_2',
      stage: 'CHARGEBACK',
    });
    expect(a).not.toBeNull();
    expect(again).toBe(a);
    expect(other).not.toBe(a);
  });

  it('a close is keyed on the outcome and where it came from, so a reversal is still told', () => {
    const close = (outcome: string, previousStatus: string) =>
      key(NotificationType.PAYMENT_DISPUTE_CLOSED, { disputeId: 'dp_1', outcome, previousStatus });
    const lost = close('LOST', 'UNDER_REVIEW');
    expect(lost).not.toBeNull();
    expect(close('LOST', 'UNDER_REVIEW')).toBe(lost); // a racing redelivery
    expect(close('WON', 'LOST')).not.toBe(lost);
    expect(close('LOST', 'WON')).not.toBe(lost); // lost again on appeal
    expect(
      key(NotificationType.PAYMENT_DISPUTE_CLOSED, { disputeId: 'dp_1', outcome: 'LOST' }),
    ).toBeNull();
  });
});
