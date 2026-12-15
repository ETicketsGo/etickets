import { EventsService } from './events.service';

/**
 * An organizer deletes an event nobody has bought into — and cannot delete one somebody has.
 * Only a draft nobody else has seen is removed; an event a reviewer has seen (here: PUBLISHED)
 * is archived instead (see event-lifecycle.ts and the HTTP integration spec).
 *
 * Requested by the owner. The rule is "no bookings of any status": a booking row, even an
 * expired hold, is a record of an attempt to buy, and settlements and payouts are financial
 * records. Those refuse the delete with a reason; everything else about the event goes with it.
 */
describe('EventsService.remove', () => {
  const owner = { id: 'u1', roles: [] } as never;

  function setup(
    counts: {
      bookings?: number;
      settlements?: number;
      payouts?: number;
      payments?: number;
      cash?: number;
    } = {},
  ) {
    const counters = {
      booking: {
        // Door cash not returned is asked with its own filter; every other count is `bookings`.
        count: jest.fn(async (args?: { where?: Record<string, unknown> }) =>
          args?.where && 'cashCollectedAt' in args.where
            ? (counts.cash ?? 0)
            : (counts.bookings ?? 0),
        ),
      },
      payment: { count: jest.fn().mockResolvedValue(counts.payments ?? 0) },
      settlement: { count: jest.fn().mockResolvedValue(counts.settlements ?? 0) },
      payout: { count: jest.fn().mockResolvedValue(counts.payouts ?? 0) },
    };
    const tx = {
      ...counters,
      checkInManifest: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      checkInDevice: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      event: {
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
      auditLog: { count: jest.fn().mockResolvedValue(0) },
      // The in-flight counts (TEST_EVENT_DEPENDENCY_SQL): none, unless a test says otherwise.
      $queryRawUnsafe: jest.fn().mockResolvedValue([{}]),
      // The row locked FOR UPDATE: what the event looks like now (the outer read's mock).
      $queryRaw: jest.fn(async () => {
        const row = await prisma.event.findUnique();
        return row
          ? [{ id: row.id, status: row.status, publishedAt: row.publishedAt ?? null }]
          : [];
      }),
    };
    // eslint-disable-next-line prefer-const
    let prisma: any;
    prisma = {
      ...counters,
      event: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'ev1',
          organizationId: 'org1',
          title: 'CMD-Hyd',
          status: 'DRAFT',
          publishedAt: null,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      auditLog: { count: jest.fn().mockResolvedValue(0) },
      $queryRawUnsafe: jest.fn().mockResolvedValue([{}]),
      $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    };
    const access = { assertMember: jest.fn().mockResolvedValue(undefined) };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const service = new EventsService(
      prisma as never,
      access as never,
      audit as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, prisma, tx, access, audit };
  }

  it('deletes a draft nobody has seen, with no bookings, and records it', async () => {
    const { service, tx, audit } = setup();
    await expect(service.remove(owner, 'ev1')).resolves.toEqual({
      ok: true,
      outcome: 'DELETED',
      eventId: 'ev1',
    });
    expect(tx.event.deleteMany).toHaveBeenCalledWith({
      where: { id: 'ev1', status: 'DRAFT', publishedAt: null },
    });
    expect(tx.checkInManifest.deleteMany).toHaveBeenCalledWith({ where: { eventId: 'ev1' } });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'EVENT_DELETED', entityId: 'ev1' }),
    );
  });

  it('archives a published event instead of deleting it, with who and why', async () => {
    const { service, prisma, tx, audit } = setup();
    prisma.event.findUnique.mockResolvedValue({
      id: 'ev1',
      organizationId: 'org1',
      title: 'CMD-Hyd',
      status: 'PUBLISHED',
      publishedAt: new Date(),
    });
    await expect(service.remove(owner, 'ev1', 'Wrong date')).resolves.toEqual({
      ok: true,
      outcome: 'ARCHIVED',
      eventId: 'ev1',
    });
    expect(tx.event.deleteMany).not.toHaveBeenCalled();
    expect(tx.event.update).toHaveBeenCalledWith({
      where: { id: 'ev1', status: 'PUBLISHED' },
      data: expect.objectContaining({
        status: 'ARCHIVED',
        archivedByUserId: 'u1',
        archiveReason: 'Wrong date',
      }),
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'EVENT_ARCHIVED', entityId: 'ev1' }),
    );
  });

  it('archives a draft whose trail shows it was submitted', async () => {
    const { service, prisma, tx } = setup();
    prisma.auditLog.count.mockResolvedValue(1);
    await expect(service.remove(owner, 'ev1')).resolves.toMatchObject({ outcome: 'ARCHIVED' });
    expect(tx.event.deleteMany).not.toHaveBeenCalled();
  });

  it('checks the caller is an owner or manager of the organization', async () => {
    const { service, access } = setup();
    await service.remove(owner, 'ev1');
    expect(access.assertMember).toHaveBeenCalledWith(
      owner,
      'org1',
      ['ORGANIZER_OWNER', 'ORGANIZER_MANAGER'],
      // Platform staff need EVENT_REVIEW: the admin console deletes spam or duplicate events.
      { permission: 'EVENT_REVIEW', operation: 'event.delete' },
    );
  });

  it('refuses while the event has any booking, and says so', async () => {
    const { service, tx } = setup({ bookings: 2 });
    await expect(service.remove(owner, 'ev1')).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringMatching(/2 bookings, so it cannot be deleted/),
    });
    expect(tx.event.deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    ['a settlement', { settlements: 1 }],
    ['a payout', { payouts: 1 }],
  ])('refuses while the event has %s', async (_name, counts) => {
    const { service, tx } = setup(counts);
    await expect(service.remove(owner, 'ev1')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(tx.event.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses to delete an event the platform team has paused', async () => {
    // Deleting would take it out of moderation — the route resume and submit already close.
    const { service, prisma, tx } = setup();
    prisma.event.findUnique.mockResolvedValue({
      id: 'ev1',
      organizationId: 'org1',
      title: 'CMD-Hyd',
      status: 'PAUSED',
      pausedByAdminAt: new Date(),
    });
    await expect(service.remove(owner, 'ev1')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(tx.event.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses when the row changed under the lock (nothing deleted)', async () => {
    const { service, tx } = setup();
    tx.event.deleteMany.mockResolvedValue({ count: 0 });
    await expect(service.remove(owner, 'ev1')).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('refuses rather than 500s when another record still points at the event', async () => {
    const { service, tx } = setup();
    tx.event.deleteMany.mockRejectedValue(Object.assign(new Error('fk'), { code: 'P2003' }));
    await expect(service.remove(owner, 'ev1')).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  describe('a cancelled event (owner, 2026-12-14: Archive did nothing on one)', () => {
    const CANCELLED = {
      id: 'ev1',
      organizationId: 'org1',
      title: 'Open Mic',
      status: 'CANCELLED',
      publishedAt: new Date('2026-12-01T00:00:00Z'),
    };

    it('is archived once every booking is refunded and nothing is in flight', async () => {
      const { service, prisma, tx } = setup({ bookings: 0, settlements: 1 });
      prisma.event.findUnique.mockResolvedValue(CANCELLED);
      // The in-flight counts the test-event archive uses: all zero.
      prisma.$queryRaw = jest.fn();
      prisma.$queryRawUnsafe = jest.fn().mockResolvedValue([{}]);
      await expect(service.remove(owner, 'ev1', 'Cancelled, all refunded')).resolves.toEqual({
        ok: true,
        outcome: 'ARCHIVED',
        eventId: 'ev1',
      });
      // Money-holding bookings only: refunded, cancelled and expired ones do not stop it.
      expect(prisma.booking.count).toHaveBeenCalledWith({
        where: {
          eventId: 'ev1',
          status: { in: ['PENDING_PAYMENT', 'CONFIRMED', 'PARTIALLY_REFUNDED', 'DISPUTED'] },
        },
      });
      expect(tx.event.update).toHaveBeenCalledWith({
        where: { id: 'ev1', status: 'CANCELLED' },
        data: expect.objectContaining({
          status: 'ARCHIVED',
          archiveReason: 'Cancelled, all refunded',
          // Cancelled before the date was recorded: it gets one, which keeps it out of payouts.
          cancelledAt: expect.any(Date),
        }),
      });
      expect(tx.event.deleteMany).not.toHaveBeenCalled();
    });

    it('is refused, saying what is left, while a booking still holds money', async () => {
      const { service, prisma, tx } = setup({ bookings: 2 });
      prisma.event.findUnique.mockResolvedValue(CANCELLED);
      await expect(service.remove(owner, 'ev1', 'Cancelled')).rejects.toMatchObject({
        message: expect.stringMatching(/cannot be archived yet.*not fully refunded: 2/),
      });
      expect(tx.event.update).not.toHaveBeenCalled();
    });

    it('is refused while a refund is still open', async () => {
      const { service, prisma, tx } = setup({ bookings: 0, settlements: 1 });
      prisma.event.findUnique.mockResolvedValue(CANCELLED);
      prisma.$queryRaw = jest.fn();
      prisma.$queryRawUnsafe = jest.fn().mockResolvedValue([{ openRefunds: 1 }]);
      await expect(service.remove(owner, 'ev1', 'Cancelled')).rejects.toMatchObject({
        details: { archiveBlockers: [expect.stringMatching(/1$/)] },
      });
      expect(tx.event.update).not.toHaveBeenCalled();
    });

    // Review of #793: a captured payment never refunded is still owed to the buyer.
    it('is refused while a captured payment was not refunded', async () => {
      const { service, prisma, tx } = setup({ bookings: 0, settlements: 1, payments: 1 });
      prisma.event.findUnique.mockResolvedValue(CANCELLED);
      await expect(service.remove(owner, 'ev1', 'Cancelled')).rejects.toMatchObject({
        details: { archiveBlockers: ['Payments not refunded: 1'] },
      });
      expect(prisma.payment.count).toHaveBeenCalledWith({
        where: {
          booking: { eventId: 'ev1' },
          status: { in: ['PROCESSING', 'AUTHORIZED', 'SUCCEEDED'] },
        },
      });
      expect(tx.event.update).not.toHaveBeenCalled();
    });

    it('is refused while door cash is not marked as returned', async () => {
      const { service, prisma, tx } = setup({ bookings: 0, settlements: 1, cash: 10 });
      prisma.event.findUnique.mockResolvedValue(CANCELLED);
      await expect(service.remove(owner, 'ev1', 'Cancelled')).rejects.toMatchObject({
        details: { archiveBlockers: ['Door cash not marked as returned: 10'] },
      });
      expect(tx.event.update).not.toHaveBeenCalled();
    });

    it('asks every money check again under the lock', async () => {
      const { service, prisma, tx } = setup({ bookings: 0, settlements: 1 });
      prisma.event.findUnique.mockResolvedValue(CANCELLED);
      // Clear before the lock, a captured payment lands before the archive commits.
      prisma.payment.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
      await expect(service.remove(owner, 'ev1', 'Cancelled')).rejects.toMatchObject({
        code: 'CONFLICT',
        message: expect.stringMatching(/Payments not refunded: 1/),
      });
      expect(tx.$queryRawUnsafe).toHaveBeenCalled();
      expect(tx.event.update).not.toHaveBeenCalled();
    });

    it('refuses rather than skips when the in-flight checks cannot run', async () => {
      const { service, prisma, tx } = setup({ bookings: 0, settlements: 1 });
      prisma.event.findUnique.mockResolvedValue(CANCELLED);
      delete prisma.$queryRawUnsafe;
      await expect(service.remove(owner, 'ev1', 'Cancelled')).rejects.toMatchObject({
        details: { archiveBlockers: ['In-flight checks could not be run'] },
      });
      expect(tx.event.update).not.toHaveBeenCalled();
    });

    it('with nothing behind it at all, goes the ordinary way (archived once published)', async () => {
      const { service, prisma, tx } = setup();
      prisma.event.findUnique.mockResolvedValue(CANCELLED);
      await expect(service.remove(owner, 'ev1', 'Cancelled')).resolves.toMatchObject({
        ok: true,
        outcome: 'ARCHIVED',
      });
      // The money checks still run once, under the lock, and find nothing.
      expect(prisma.payment.count).toHaveBeenCalledTimes(1);
      expect(tx.event.update).toHaveBeenCalled();
    });
  });
});
