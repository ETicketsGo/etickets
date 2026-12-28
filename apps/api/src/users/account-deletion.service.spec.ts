import { AccountDeletionService, EXIT_FEEDBACK_WAIT_MS } from './account-deletion.service';
import { AppException } from '../common/errors';

/**
 * Deletion is irreversible and legally load-bearing, so these tests are as much about
 * what SURVIVES as about what is removed.
 */

function makeService(
  opts: {
    user?: unknown;
    ownerCounts?: { organizationId: string; _count: { _all: number } }[];
    consentRows?: unknown[];
    guestBookings?: { id: string }[];
    config?: Record<string, string | undefined>;
  } = {},
) {
  const tx = {
    organizerFollow: { deleteMany: jest.fn() },
    savedEvent: { deleteMany: jest.fn() },
    organizerNotificationPreference: { deleteMany: jest.fn() },
    communicationConsent: {
      findMany: jest.fn().mockResolvedValue(opts.consentRows ?? []),
      create: jest.fn(),
      updateMany: jest.fn(),
    },
    refreshToken: { deleteMany: jest.fn() },
    pushSubscription: { deleteMany: jest.fn() },
    userDevice: { deleteMany: jest.fn() },
    notificationPreference: { deleteMany: jest.fn() },
    notification: { deleteMany: jest.fn() },
    review: { deleteMany: jest.fn() },
    eventFeedbackRequest: { deleteMany: jest.fn() },
    organizerPlatformFeedback: { updateMany: jest.fn() },
    organizationMember: { deleteMany: jest.fn() },
    booking: {
      updateMany: jest.fn(),
      findMany: jest.fn().mockResolvedValue(opts.guestBookings ?? []),
    },
    ticket: { updateMany: jest.fn() },
    marketingConsent: { updateMany: jest.fn() },
    ticketInvite: { updateMany: jest.fn() },
    feedback: {
      updateMany: jest.fn(),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    user: { update: jest.fn() },
    auditLog: { create: jest.fn() },
  };

  const prisma = {
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          opts.user === undefined
            ? { id: 'u_1', email: 'asha@example.test', status: 'ACTIVE', memberships: [] }
            : opts.user,
        ),
    },
    organizationMember: { groupBy: jest.fn().mockResolvedValue(opts.ownerCounts ?? []) },
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<void>) => fn(tx)),
    // The same mocks as the transaction's, so a test reads one place whichever wrote.
    feedback: tx.feedback,
  };
  const config = opts.config ? ({ get: (k: string) => opts.config![k] } as never) : undefined;

  return { service: new AccountDeletionService(prisma as never, config), prisma, tx };
}

describe('what is removed', () => {
  it('destroys every session so access ends immediately', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1');

    expect(tx.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u_1' } });
  });

  it('revokes push devices, subscriptions, prefs, notifications and reviews', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1');

    for (const model of [
      tx.pushSubscription,
      tx.userDevice,
      tx.notificationPreference,
      tx.notification,
      tx.review,
    ]) {
      expect(model.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u_1' } });
    }
  });

  it('revokes organization memberships', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1');

    expect(tx.organizationMember.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u_1' } });
  });
});

describe('organizer follows and consent', () => {
  it('deletes follows and per-organizer preferences', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1');

    expect(tx.organizerFollow.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u_1' } });
    expect(tx.savedEvent.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u_1' } });
    expect(tx.organizerNotificationPreference.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u_1' },
    });
  });

  it('closes an open organizer email grant, then unlinks the evidence from the account', async () => {
    const at = (s: number) => new Date(Date.UTC(2026, 9, 1, 0, 0, s));
    const row = (purpose: string, granted: boolean, second: number, organizationId = 'org_a') => ({
      purpose,
      organizationId,
      channel: 'email',
      granted,
      source: 'x',
      policyVersion: null,
      createdAt: at(second),
    });
    const { service, tx } = makeService({
      consentRows: [
        row('ORGANIZER_UPDATES', true, 1),
        // Already withdrawn: no second withdrawal is written for it.
        row('OFFERS', true, 1),
        row('OFFERS', false, 2),
      ],
    });

    await service.deleteMe('u_1');

    expect(tx.communicationConsent.create).toHaveBeenCalledTimes(1);
    expect(tx.communicationConsent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: null,
        organizationId: 'org_a',
        purpose: 'ORGANIZER_UPDATES',
        granted: false,
        source: 'withdrawn-on-account-deletion',
        // The hash of the address, never the address.
        subjectHash: expect.stringMatching(/^(k1:)?[0-9a-f]{64}$/),
      }),
    });
    expect(tx.communicationConsent.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u_1' },
      data: { userId: null },
    });
    expect(tx.communicationConsent).not.toHaveProperty('deleteMany');
  });
});

describe('retention and feedback rows', () => {
  it('deletes the "How was it?" requests, which say which events the person went to', async () => {
    const { service, tx } = makeService();
    await service.deleteMe('u_1');
    expect(tx.eventFeedbackRequest.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u_1' } });
  });

  it('keeps platform feedback scores but removes the person and their comment', async () => {
    const { service, tx } = makeService();
    await service.deleteMe('u_1');
    expect(tx.organizerPlatformFeedback.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u_1' },
      data: { userId: null, comment: null },
    });
  });
});

describe('what is retained, and anonymised', () => {
  it('keeps bookings but strips the personal data from them', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1');

    // updateMany, never deleteMany: the amounts, currency, reference and payment rows
    // are the records being retained for tax and dispute purposes.
    expect(tx.booking.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u_1' },
      data: {
        buyerName: 'Deleted user',
        buyerEmail: 'deleted+u_1@deleted.invalid',
        buyerPhone: null,
      },
    });
    expect(tx.booking).not.toHaveProperty('deleteMany');
  });

  it('keeps tickets valid while removing the attendee identity', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1');

    const call = tx.ticket.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ attendeeUserId: 'u_1' });
    expect(call.data.attendeeUserId).toBeNull();
    expect(call.data.holderName).toBeNull();
    expect(call.data.holderEmail).toBeNull();
    // Deleting an account is not cancelling the tickets it bought — someone may be
    // about to walk through a gate with one.
    expect(call.data).not.toHaveProperty('status');
    expect(call.data).not.toHaveProperty('serial');
  });

  it('anonymises the user row rather than deleting it', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1');

    const data = tx.user.update.mock.calls[0][0].data;
    expect(data.status).toBe('DELETED');
    expect(data.email).toBe('deleted+u_1@deleted.invalid');
    expect(data.fullName).toBe('Deleted user');
    expect(data.roles).toEqual(['CUSTOMER']);
  });

  it('removes the verified phone number', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1');

    const data = tx.user.update.mock.calls[0][0].data;
    expect(data.phone).toBeNull();
    expect(data.phoneVerifiedAt).toBeNull();
  });

  it('leaves a password hash that is valid bcrypt but matches nothing', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1');

    const hash = tx.user.update.mock.calls[0][0].data.passwordHash as string;
    // A sentinel string would make bcrypt.compare throw on a later login attempt,
    // turning a clean rejection into a 500.
    expect(hash).toMatch(/^\$2[aby]\$/);
    expect(hash).not.toContain('DELETED');
  });

  it('uses the reserved .invalid TLD so the address can never be routed', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1');

    expect(tx.user.update.mock.calls[0][0].data.email).toMatch(/@deleted\.invalid$/);
  });
});

describe('audit trail', () => {
  it('records the deletion without retaining personal data', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1', { reason: 'PRIVACY' });

    const entry = tx.auditLog.create.mock.calls[0][0].data;
    expect(entry.action).toBe('USER_SELF_DELETED');
    expect(entry.entityId).toBe('u_1');
    // The old email must NOT be here: the audit log outlives the deletion, and a
    // subject-access request would surface it.
    expect(JSON.stringify(entry)).not.toContain('@');
  });

  it('reduces a free-text reason to a known category', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1', { reason: 'your app charged me twice, ref 12345' });

    // Verbatim grievances would be retained in a table that survives the deletion.
    expect(tx.auditLog.create.mock.calls[0][0].data.metadata.reason).toBe('OTHER');
  });

  it('records no reason when none was given', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1');

    expect(tx.auditLog.create.mock.calls[0][0].data.metadata.reason).toBeNull();
  });

  /*
    Replaces 'bounds the user agent'. The row used to keep the caller's IP and a 200-character
    user agent; it now keeps neither, so there is nothing left to bound. An IP beside "this
    account deleted itself" is the identifying link the deletion removes everywhere else.
  */
  it('stores no IP address or user agent', async () => {
    const { service, tx } = makeService();

    await service.deleteMe('u_1', {
      reason: 'PRIVACY',
      ip: '203.0.113.9',
      userAgent: 'Mozilla/5.0 (secret-device)',
    } as never);

    const entry = tx.auditLog.create.mock.calls[0][0].data;
    expect(entry).not.toHaveProperty('ip');
    expect(entry.metadata).toEqual({ reason: 'PRIVACY' });
    const text = JSON.stringify(entry);
    expect(text).not.toContain('203.0.113.9');
    expect(text).not.toContain('secret-device');
  });
});

describe('idempotency', () => {
  it('returns success for an already-deleted account instead of an error', async () => {
    const { service, tx } = makeService({
      user: { id: 'u_1', status: 'DELETED', memberships: [] },
    });

    const result = await service.deleteMe('u_1');

    // A client retrying after a dropped response must not be told its deletion failed.
    expect(result).toMatchObject({ status: 'DELETED', alreadyDeleted: true });
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('does not re-anonymise or re-audit on a repeat call', async () => {
    const { service, tx } = makeService({
      user: { id: 'u_1', status: 'DELETED', memberships: [] },
    });

    await service.deleteMe('u_1');

    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(tx.booking.updateMany).not.toHaveBeenCalled();
  });

  it('404s an unknown user', async () => {
    const { service } = makeService({ user: null });

    await expect(service.deleteMe('nope')).rejects.toBeInstanceOf(AppException);
  });
});

describe('organization owners', () => {
  const soleOwner = {
    id: 'u_1',
    status: 'ACTIVE',
    memberships: [{ organizationId: 'org_1', role: 'ORGANIZER_OWNER', status: 'ACTIVE' }],
  };

  it('refuses when the caller is the only active owner', async () => {
    const { service, tx } = makeService({
      user: soleOwner,
      ownerCounts: [{ organizationId: 'org_1', _count: { _all: 1 } }],
    });

    await expect(service.deleteMe('u_1')).rejects.toBeInstanceOf(AppException);
    // Nothing is touched — a customer-facing action must not half-dismantle a business.
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.refreshToken.deleteMany).not.toHaveBeenCalled();
  });

  it('allows deletion when another active owner remains', async () => {
    const { service, tx } = makeService({
      user: soleOwner,
      ownerCounts: [{ organizationId: 'org_1', _count: { _all: 2 } }],
    });

    await service.deleteMe('u_1');

    expect(tx.user.update).toHaveBeenCalled();
  });

  it('allows deletion for a non-owner member', async () => {
    const { service, tx } = makeService({
      user: {
        id: 'u_1',
        status: 'ACTIVE',
        memberships: [{ organizationId: 'org_1', role: 'ORGANIZER_MANAGER', status: 'ACTIVE' }],
      },
    });

    await service.deleteMe('u_1');

    expect(tx.user.update).toHaveBeenCalled();
  });

  it('ignores an inactive owner membership', async () => {
    const { service, tx } = makeService({
      user: {
        id: 'u_1',
        status: 'ACTIVE',
        memberships: [{ organizationId: 'org_1', role: 'ORGANIZER_OWNER', status: 'REMOVED' }],
      },
    });

    await service.deleteMe('u_1');

    expect(tx.user.update).toHaveBeenCalled();
  });

  it('blocks on ANY stranded organization when the user owns several', async () => {
    const { service } = makeService({
      user: {
        id: 'u_1',
        status: 'ACTIVE',
        memberships: [
          { organizationId: 'org_1', role: 'ORGANIZER_OWNER', status: 'ACTIVE' },
          { organizationId: 'org_2', role: 'ORGANIZER_OWNER', status: 'ACTIVE' },
        ],
      },
      // org_1 has a co-owner; org_2 does not.
      ownerCounts: [
        { organizationId: 'org_1', _count: { _all: 2 } },
        { organizationId: 'org_2', _count: { _all: 1 } },
      ],
    });

    await expect(service.deleteMe('u_1')).rejects.toBeInstanceOf(AppException);
  });
});

describe('bookings, refunds and organizer businesses still in flight', () => {
  it('deletes while an upcoming booking is held, without cancelling, refunding or re-owning it', async () => {
    const { service, tx } = makeService();
    await service.deleteMe('u_1');
    // The account's bookings: only the buyer identity changes. Status (CONFIRMED stays
    // CONFIRMED), amounts and the account link are untouched, so the ticket stays valid.
    expect(tx.booking.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u_1' },
      data: {
        buyerName: 'Deleted user',
        buyerEmail: 'deleted+u_1@deleted.invalid',
        buyerPhone: null,
      },
    });
    for (const [call] of tx.ticket.updateMany.mock.calls) {
      for (const field of ['status', 'bookingId', 'serial', 'qrNonce', 'validFrom', 'validUntil']) {
        expect(call.data).not.toHaveProperty(field);
      }
    }
  });

  it('leaves a pending refund to finish: no refund, payment or ledger row is reachable', async () => {
    const { service, tx } = makeService();
    await service.deleteMe('u_1');
    for (const model of ['refund', 'refundRequest', 'payment', 'paymentIntent', 'ledgerEntry']) {
      expect(tx).not.toHaveProperty(model);
    }
  });

  it("never touches an organizer's organization, events, balance or payouts", async () => {
    const { service, tx } = makeService({
      user: {
        id: 'u_1',
        status: 'ACTIVE',
        memberships: [{ organizationId: 'org_1', role: 'ORGANIZER_OWNER', status: 'ACTIVE' }],
      },
      ownerCounts: [{ organizationId: 'org_1', _count: { _all: 2 } }],
    });
    await service.deleteMe('u_1');
    // Only this person's membership goes; the business, its upcoming events and the money it
    // is owed stay with the remaining owner.
    expect(tx.organizationMember.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u_1' } });
    for (const model of [
      'organization',
      'event',
      'eventSession',
      'payout',
      'payoutAllocation',
      'settlement',
      'organizerBalance',
    ]) {
      expect(tx).not.toHaveProperty(model);
    }
  });

  it('refuses a sole owner whose organization has upcoming events or money owed, changing nothing', async () => {
    const { service, tx, prisma } = makeService({
      user: {
        id: 'u_1',
        status: 'ACTIVE',
        memberships: [{ organizationId: 'org_1', role: 'ORGANIZER_OWNER', status: 'ACTIVE' }],
      },
      ownerCounts: [{ organizationId: 'org_1', _count: { _all: 1 } }],
    });
    await expect(service.deleteMe('u_1')).rejects.toMatchObject({
      code: 'ACCOUNT_DELETION_BLOCKED',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('atomicity', () => {
  it('performs every mutation inside one transaction', async () => {
    const { service, prisma } = makeService();

    await service.deleteMe('u_1');

    // A partial deletion — sessions gone but data intact, or the reverse — is worse
    // than either outcome.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe('identity held outside the user row', () => {
  const ANON = 'deleted+u_1@deleted.invalid';
  const verifiedUser = {
    id: 'u_1',
    email: 'Asha@Example.test',
    emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
    phone: '+919800000001',
    phoneVerifiedAt: new Date('2026-01-01T00:00:00Z'),
    status: 'ACTIVE',
    memberships: [],
  };
  const unverifiedUser = {
    id: 'u_1',
    email: 'asha@example.test',
    emailVerifiedAt: null,
    phone: '+919800000001',
    phoneVerifiedAt: null,
    status: 'ACTIVE',
    memberships: [],
  };

  describe('marketing consent', () => {
    it('anonymises email and phone on the user rows and keeps the rows', async () => {
      const { service, tx } = makeService({ user: unverifiedUser });

      await service.deleteMe('u_1');

      expect(tx.marketingConsent.updateMany).toHaveBeenCalledWith({
        where: { OR: [{ userId: 'u_1' }] },
        data: { email: ANON, phone: null },
      });
      // Evidence: never deleted, and the consent facts are never rewritten.
      expect(tx.marketingConsent).not.toHaveProperty('deleteMany');
      const data = tx.marketingConsent.updateMany.mock.calls[0][0].data;
      for (const kept of [
        'granted',
        'source',
        'createdAt',
        'policyVersion',
        'channel',
        'country',
      ]) {
        expect(data).not.toHaveProperty(kept);
      }
    });

    it('also covers consent given at a guest checkout with the VERIFIED email', async () => {
      const { service, tx } = makeService({ user: verifiedUser });

      await service.deleteMe('u_1');

      expect(tx.marketingConsent.updateMany.mock.calls[0][0].where).toEqual({
        OR: [{ userId: 'u_1' }, { email: 'asha@example.test' }],
      });
    });
  });

  describe('ticket invites', () => {
    it('anonymises invites to the verified email and phone, or accepted by the user', async () => {
      const { service, tx } = makeService({ user: verifiedUser });

      await service.deleteMe('u_1');

      expect(tx.ticketInvite.updateMany).toHaveBeenCalledWith({
        where: {
          OR: [
            { acceptedByUserId: 'u_1' },
            { email: { equals: 'asha@example.test', mode: 'insensitive' } },
            { phone: '+919800000001' },
          ],
        },
        data: { email: null, phone: null },
      });
      expect(tx.ticketInvite).not.toHaveProperty('deleteMany');
    });

    it('matches by address only when the account proved it', async () => {
      const { service, tx } = makeService({ user: unverifiedUser });

      await service.deleteMe('u_1');

      expect(tx.ticketInvite.updateMany.mock.calls[0][0].where).toEqual({
        OR: [{ acceptedByUserId: 'u_1' }],
      });
    });
  });

  describe('feedback', () => {
    it('anonymises the email on the user feedback and keeps the request', async () => {
      const { service, tx } = makeService();

      await service.deleteMe('u_1');

      expect(tx.feedback.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u_1', email: { not: null } },
        data: { email: ANON },
      });
      expect(tx.feedback).not.toHaveProperty('deleteMany');
    });
  });

  describe('guest bookings', () => {
    it('anonymises guest bookings made with the verified email, and their tickets', async () => {
      const { service, tx } = makeService({
        user: verifiedUser,
        guestBookings: [{ id: 'b_g1' }, { id: 'b_g2' }],
      });

      await service.deleteMe('u_1');

      expect(tx.booking.findMany).toHaveBeenCalledWith({
        where: { userId: null, buyerEmail: { equals: 'asha@example.test', mode: 'insensitive' } },
        select: { id: true },
      });
      expect(tx.booking.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['b_g1', 'b_g2'] }, userId: null },
        data: { buyerName: 'Deleted user', buyerEmail: ANON, buyerPhone: null },
      });
      const ticketCall = tx.ticket.updateMany.mock.calls
        .map((c: unknown[]) => c[0] as { where: Record<string, unknown>; data: object })
        .find((c: { where: Record<string, unknown> }) => c.where.bookingId);
      // A ticket somebody else has claimed into their own account is theirs, not this person's.
      expect(ticketCall?.where).toEqual({
        bookingId: { in: ['b_g1', 'b_g2'] },
        attendeeUserId: null,
      });
      expect(ticketCall?.data).toMatchObject({
        holderName: null,
        holderEmail: null,
        attendeePhone: null,
      });
      expect(ticketCall?.data).not.toHaveProperty('status');
      expect(ticketCall?.data).not.toHaveProperty('serial');
    });

    it('removes "How was it?" requests (rating, comment) on the guest bookings it anonymises', async () => {
      const { service, tx } = makeService({
        user: verifiedUser,
        guestBookings: [{ id: 'b_g1' }, { id: 'b_g2' }],
      });

      await service.deleteMe('u_1');

      expect(tx.eventFeedbackRequest.deleteMany).toHaveBeenCalledWith({
        where: { bookingId: { in: ['b_g1', 'b_g2'] } },
      });
      // ... as well as the account's own.
      expect(tx.eventFeedbackRequest.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u_1' } });
    });

    it('does not touch guest bookings when the email was never verified', async () => {
      const { service, tx } = makeService({
        user: unverifiedUser,
        guestBookings: [{ id: 'b_g1' }],
      });

      await service.deleteMe('u_1');

      expect(tx.booking.findMany).not.toHaveBeenCalled();
      // Only the account-owned bookings are anonymised.
      expect(tx.booking.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.booking.updateMany.mock.calls[0][0].where).toEqual({ userId: 'u_1' });
      expect(tx.ticket.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.ticket.updateMany.mock.calls[0][0].where).toEqual({ attendeeUserId: 'u_1' });
    });

    it('does nothing more when the verified email matches no guest booking', async () => {
      const { service, tx } = makeService({ user: verifiedUser, guestBookings: [] });

      await service.deleteMe('u_1');

      expect(tx.booking.findMany).toHaveBeenCalledTimes(1);
      expect(tx.booking.updateMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('financial retention', () => {
    const FINANCIAL = [
      'totalMinor',
      'subtotalMinor',
      'amountMinor',
      'currency',
      'status',
      'reference',
      'taxMinor',
      'feeMinor',
      'organizationId',
      'eventId',
      'userId',
    ];

    it('changes only identity fields on bookings, and never deletes a financial row', async () => {
      const { service, tx } = makeService({
        user: verifiedUser,
        guestBookings: [{ id: 'b_g1' }],
      });

      await service.deleteMe('u_1');

      expect(tx.booking.updateMany).toHaveBeenCalledTimes(2);
      for (const [call] of tx.booking.updateMany.mock.calls) {
        expect(Object.keys(call.data).sort()).toEqual(['buyerEmail', 'buyerName', 'buyerPhone']);
        for (const field of FINANCIAL) expect(call.data).not.toHaveProperty(field);
      }
      for (const model of ['booking', 'ticket', 'marketingConsent', 'ticketInvite', 'feedback']) {
        expect((tx as unknown as Record<string, object>)[model]).not.toHaveProperty('deleteMany');
      }
      // No payment, refund, receipt, invoice, payout, settlement or tax model is reachable.
      for (const model of [
        'payment',
        'refund',
        'receipt',
        'invoice',
        'payout',
        'settlement',
        'taxLine',
      ]) {
        expect(tx).not.toHaveProperty(model);
      }
    });

    it('does every new step inside the same single transaction', async () => {
      const { service, prisma, tx } = makeService({
        user: verifiedUser,
        guestBookings: [{ id: 'b_g1' }],
      });

      await service.deleteMe('u_1');

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.marketingConsent.updateMany).toHaveBeenCalled();
      expect(tx.ticketInvite.updateMany).toHaveBeenCalled();
      expect(tx.feedback.updateMany).toHaveBeenCalled();
      expect(prisma).not.toHaveProperty('marketingConsent');
      expect(prisma).not.toHaveProperty('booking');
    });
  });
});

describe('optional "why are you leaving?" (EXIT_FEEDBACK_ENABLED)', () => {
  const on = { EXIT_FEEDBACK_ENABLED: 'true' };

  it('stores the reason and scrubbed comment with no user, no email and only the day', async () => {
    const { service, prisma } = makeService({ config: on });
    await service.deleteMe('u_1', { reason: 'privacy', comment: 'Too many mails to a@b.co' });
    expect(prisma.feedback.create).toHaveBeenCalledTimes(1);
    const data = prisma.feedback.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      kind: 'ACCOUNT_DELETION',
      userId: null,
      email: null,
      subject: 'PRIVACY',
      message: 'Too many mails to [email removed]',
      status: 'CLOSED',
      metadata: { reason: 'PRIVACY', audience: 'CUSTOMER' },
    });
    // Nothing carries the moment: both stamps are the day, the id is random (a cuid embeds its
    // creation time), the reference is random (not the support sequence).
    expect((data.createdAt as Date).toISOString()).toMatch(/T00:00:00\.000Z$/);
    expect(data.updatedAt).toEqual(data.createdAt);
    expect(data.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    // No support reference either: the sequence number would date it between its neighbours.
    expect(prisma.feedback.update).toHaveBeenCalledWith({
      where: { id: data.id },
      data: { reference: null, updatedAt: data.createdAt },
    });
    // Nothing in the row points back at the account.
    expect(JSON.stringify(data)).not.toContain('u_1');
  });

  it('marks an organizer team member as ORGANIZER (they leave by deleting their account)', async () => {
    const { service, prisma } = makeService({
      config: on,
      user: {
        id: 'u_1',
        email: 'asha@example.test',
        status: 'ACTIVE',
        memberships: [{ organizationId: 'o_1', role: 'ORGANIZER_STAFF', status: 'ACTIVE' }],
      },
    });
    await service.deleteMe('u_1', { reason: 'NOT_USING' });
    expect(prisma.feedback.create.mock.calls[0][0].data.metadata.audience).toBe('ORGANIZER');
  });

  it('writes nothing while the switch is off, or when nothing was said', async () => {
    const off = makeService();
    await off.service.deleteMe('u_1', { reason: 'PRIVACY', comment: 'bye' });
    expect(off.prisma.feedback.create).not.toHaveBeenCalled();
    const silent = makeService({ config: on });
    await silent.service.deleteMe('u_1', {});
    expect(silent.prisma.feedback.create).not.toHaveBeenCalled();
  });

  it('still reports the deletion done when storing the feedback fails', async () => {
    const { service, prisma } = makeService({ config: on });
    prisma.feedback.create.mockRejectedValueOnce(new Error('db down'));
    await expect(service.deleteMe('u_1', { reason: 'PRIVACY' })).resolves.toMatchObject({
      status: 'DELETED',
    });
  });
  it('writes the feedback only after the deletion has committed', async () => {
    const { service, prisma, tx } = makeService({ config: on });
    const order: string[] = [];
    tx.user.update.mockImplementation(async () => void order.push('deleted'));
    prisma.feedback.create.mockImplementation(async () => void order.push('feedback'));
    await service.deleteMe('u_1', { reason: 'PRIVACY' });
    expect(order).toEqual(['deleted', 'feedback']);
  });

  it('does not keep the person waiting on a feedback save that hangs', async () => {
    const { service, prisma, tx } = makeService({ config: on });
    prisma.feedback.create.mockReturnValue(new Promise(() => undefined));
    const started = Date.now();
    await expect(service.deleteMe('u_1', { reason: 'PRIVACY' })).resolves.toMatchObject({
      status: 'DELETED',
    });
    // Real timers: bounded by EXIT_FEEDBACK_WAIT_MS (plus the bcrypt hash), never the save.
    expect(Date.now() - started).toBeLessThan(EXIT_FEEDBACK_WAIT_MS + 3_000);
    expect(tx.user.update).toHaveBeenCalled();
  }, 15_000);
});
