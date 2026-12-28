import { Role } from '@eticketsgo/shared-types';
import {
  type Client,
  type World,
  cleanWorld,
  loadDatabaseUrl,
  makeWorld,
  newClient,
  sell,
} from './payout-scoping.fixture';
import { PayoutsService } from './payouts.service';

/**
 * integration-real-postgres: EVERY payout waits for the provider's money.
 *
 * Standard terms here (no early release anywhere): the holding period has run, and that alone
 * used to make the money payable. Now a payout is prepared - by the organizer, by staff or by
 * the automatic run - and a transfer recorded only when each booking has a captured payment and
 * the provider has settled each payment, as recorded `PaymentProviderSettlement` evidence. The
 * provider is played by a stub that either says "still pending" (writes nothing) or settles.
 */
describe('integration-real-postgres: provider funds gate on every payout', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let w: World | undefined;
  const audits: Array<{ action: string; metadata?: Record<string, unknown> }> = [];
  const owner = { id: 'funds-owner', roles: [] } as never;
  const admin = { id: 'funds-admin', roles: [Role.SUPER_ADMIN] } as never;
  const asked: string[][] = [];

  /** The provider says nothing has settled yet: asked, writes nothing. */
  const pendingProvider = {
    refreshPayments: async (ids: string[]) => void asked.push([...ids]),
  };
  /** The provider has settled every payment it is asked about. */
  const settlingProvider = {
    refreshPayments: async (ids: string[]) => {
      asked.push([...ids]);
      const payments = await db!.payment.findMany({
        where: { id: { in: ids } },
        select: { id: true, amountMinor: true },
      });
      await db!.paymentProviderSettlement.createMany({
        data: payments.map((p: { id: string; amountMinor: number }) => ({
          paymentId: p.id,
          provider: 'razorpay',
          settlementRef: 'setl_gate_1',
          amountMinor: p.amountMinor,
          source: 'RAZORPAY_RECON',
        })),
        skipDuplicates: true,
      });
    },
  };

  const payoutsFor = (funds?: unknown) =>
    new PayoutsService(
      db as never,
      { assertMember: async () => undefined } as never,
      { record: async (a: never) => void audits.push(a) } as never,
      // Standard terms: the shows ended a day ago and the hold has run.
      {
        effectiveFor: async () => ({
          holdDays: 0,
          minPayoutMinor: {},
          source: { holdDays: 'default', minPayoutMinor: 'default' },
        }),
      } as never,
      undefined,
      undefined,
      undefined,
      funds as never,
    );

  /** A sale whose payment Razorpay captured and has NOT settled yet. */
  async function unsettledSale(eventId: string, subtotalMinor: number, orgId = w!.orgA) {
    const booking = await sell(db!, w!, orgId, eventId, { subtotalMinor }, { payment: false });
    return db!.payment.create({
      data: {
        bookingId: booking.id,
        provider: 'razorpay',
        status: 'SUCCEEDED',
        amountMinor: subtotalMinor,
        currency: 'INR',
        providerRef: `pay_gate_${booking.id}`,
        paidAt: new Date(),
      },
    });
  }

  beforeAll(async () => {
    if (!url) return;
    db = newClient(url);
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      console.warn('[integration-real-postgres] SKIPPED - DB unavailable');
    }
    if (available) w = await makeWorld(db, `funds-${Date.now()}`);
  });
  afterAll(async () => {
    if (db) {
      if (w) await cleanWorld(db, w).catch(() => undefined);
      await db.$disconnect();
    }
  });

  it('prepares nothing from money the provider has not settled, by any route, asking once each', async () => {
    if (!available) return;
    const p1 = await unsettledSale(w!.a1, 40_000);
    const p2 = await unsettledSale(w!.a1, 25_000);

    for (const prepare of [
      () => payoutsFor(pendingProvider).generate(owner, w!.orgA, w!.a1),
      () => payoutsFor(pendingProvider).adminGenerate(admin, w!.orgA, w!.a1),
      () => payoutsFor(pendingProvider).generateAutomatically(w!.orgA, new Date()),
    ]) {
      asked.length = 0;
      await expect(prepare()).rejects.toMatchObject({
        status: 409,
        details: { reason: 'PROVIDER_FUNDS_PENDING' },
      });
      // The provider was asked about exactly the unsettled payments, once.
      expect(asked).toHaveLength(1);
      expect([...asked[0]].sort()).toEqual([p1.id, p2.id].sort());
    }
    expect(await db!.payout.count({ where: { organizationId: w!.orgA } })).toBe(0);

    // With no way to ask at all, it is refused the same way: unknown is never settled.
    await expect(payoutsFor().generate(owner, w!.orgA, w!.a1)).rejects.toMatchObject({
      status: 409,
    });
    expect(await db!.payout.count({ where: { organizationId: w!.orgA } })).toBe(0);
  });

  it('never pays out a booking with no captured payment on record', async () => {
    if (!available) return;
    await sell(db!, w!, w!.orgA, w!.a2, { subtotalMinor: 30_000 }, { payment: false });
    asked.length = 0;
    const refusal = await payoutsFor(settlingProvider)
      .generate(owner, w!.orgA, w!.a2)
      .catch((e: unknown) => e as { status: number; message: string });
    expect(refusal).toMatchObject({ status: 409 });
    expect(String((refusal as { message: string }).message)).toMatch(/no captured payment/);
    expect(asked).toHaveLength(0);
    expect(await db!.payout.count({ where: { organizationId: w!.orgA } })).toBe(0);
  });

  it('once the provider settles, prepares from the recorded evidence and records the transfer', async () => {
    if (!available) return;
    asked.length = 0;
    const [payout] = await payoutsFor(settlingProvider).generate(owner, w!.orgA, w!.a1);
    expect(payout.netMinor).toBe(65_000);
    expect(asked).toHaveLength(1);
    const evidence = await db!.paymentProviderSettlement.count({
      where: { payment: { booking: { eventId: w!.a1 } } },
    });
    expect(evidence).toBe(2);

    // The admin list carries the proof and no funds hold.
    const listed = (await payoutsFor(pendingProvider).adminList()).find((p) => p.id === payout.id);
    expect(listed?.funds).toMatchObject({ proven: true, settledMinor: 65_000, waitingMinor: 0 });
    expect(listed?.hold?.code).not.toBe('PROVIDER_FUNDS_PENDING');

    // Already proven: recording does not ask the provider again.
    asked.length = 0;
    await payoutsFor(pendingProvider).markPaid(admin, payout.id, { reference: 'UTR-GATE-1' });
    expect(asked).toHaveLength(0);
    expect((await db!.payout.findUnique({ where: { id: payout.id } }))?.status).toBe('PAID');
  });

  it('records no transfer for a payout whose evidence is missing, and says why on both lists', async () => {
    if (!available) return;
    const late = await unsettledSale(w!.a1, 10_000);
    // Prepared while settled, then the evidence is gone (as if it had never been recorded).
    const [payout] = await payoutsFor(settlingProvider).generate(owner, w!.orgA, w!.a1);
    await db!.paymentProviderSettlement.delete({ where: { paymentId: late.id } });

    const listed = (await payoutsFor().adminList()).find((p) => p.id === payout.id);
    expect(listed?.funds).toMatchObject({ proven: false, waitingMinor: 10_000 });
    expect(listed?.hold).toMatchObject({ code: 'PROVIDER_FUNDS_PENDING' });
    expect(String(listed?.hold?.message)).toMatch(/Waiting for provider funds/);
    const organizerView = (await payoutsFor().listForOrg(owner, w!.orgA)).find(
      (p) => p.id === payout.id,
    );
    expect(organizerView?.funds).toMatchObject({ proven: false, waitingMinor: 10_000 });

    audits.length = 0;
    await expect(
      payoutsFor(pendingProvider).markPaid(admin, payout.id, {
        reference: 'UTR-GATE-2',
        amountConfirmedMinor: 10_000,
      }),
    ).rejects.toMatchObject({ status: 409, details: { reason: 'PROVIDER_FUNDS_NOT_SETTLED' } });
    expect((await db!.payout.findUnique({ where: { id: payout.id } }))?.status).not.toBe('PAID');
    expect(
      audits.filter(
        (a) =>
          a.action === 'PAYOUT_PAID' &&
          a.metadata?.outcome === 'REFUSED' &&
          a.metadata?.reasonCode === 'PROVIDER_FUNDS_NOT_SETTLED',
      ),
    ).toHaveLength(1);

    // The provider settles: the same request now goes through, once.
    await payoutsFor(settlingProvider).markPaid(admin, payout.id, {
      reference: 'UTR-GATE-2',
      amountConfirmedMinor: 10_000,
    });
    expect((await db!.payout.findUnique({ where: { id: payout.id } }))?.status).toBe('PAID');
  });

  /*
    Owner policy 2026-12-15: the Super Admin may prepare and pay before the provider settles,
    paying from company funds. It is a choice they make explicitly (`companyFunds`), shown as a
    warning, audited with the unsettled amount; nobody else may, and duplicates stay refused.
  */
  it('lets an active Super Admin prepare and pay from company funds before settlement, and nobody else', async () => {
    if (!available) return;
    const founderId = `funds-founder-${Date.now()}`;
    await db!.user.create({
      data: {
        id: founderId,
        email: `${founderId}@example.test`,
        passwordHash: 'x',
        fullName: 'Founder',
        roles: [Role.ADMIN, Role.SUPER_ADMIN],
        status: 'ACTIVE',
      } as never,
    });
    const founder = { id: founderId, roles: [Role.ADMIN, Role.SUPER_ADMIN] } as never;
    try {
      await unsettledSale(w!.b1, 12_000, w!.orgB);
      const before = await db!.payout.count({ where: { organizationId: w!.orgB } });

      // Without the explicit choice it is still refused, for the Super Admin too.
      await expect(
        payoutsFor(pendingProvider).adminGenerate(founder, w!.orgB, w!.b1),
      ).rejects.toMatchObject({ status: 409, details: { reason: 'PROVIDER_FUNDS_PENDING' } });
      // A token that SAYS Super Admin but no such active user in the database: refused.
      await expect(
        payoutsFor(pendingProvider).adminGenerate(admin, w!.orgB, w!.b1, { companyFunds: true }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await db!.payout.count({ where: { organizationId: w!.orgB } })).toBe(before);

      const [payout] = await payoutsFor(pendingProvider).adminGenerate(founder, w!.orgB, w!.b1, {
        companyFunds: true,
      });
      expect(payout.netMinor).toBeGreaterThan(0);

      // The list warns the Super Admin instead of holding the payout; others still see a hold.
      const mine = (await payoutsFor().adminList(founder)).find((p) => p.id === payout.id);
      expect(mine?.hold).toBeNull();
      expect(String(mine?.fundsWarning)).toMatch(/Waiting for provider funds/);
      const theirs = (await payoutsFor().adminList(admin)).find((p) => p.id === payout.id);
      expect(theirs?.hold).toMatchObject({ code: 'PROVIDER_FUNDS_PENDING' });

      // Paying: refused without the choice, refused for anyone else, recorded once with it.
      await expect(
        payoutsFor(pendingProvider).markPaid(founder, payout.id, {
          reference: 'UTR-CF-1',
          amountConfirmedMinor: payout.netMinor,
        }),
      ).rejects.toMatchObject({ status: 409, details: { reason: 'PROVIDER_FUNDS_NOT_SETTLED' } });
      await expect(
        payoutsFor(pendingProvider).markPaid(admin, payout.id, {
          reference: 'UTR-CF-1',
          amountConfirmedMinor: payout.netMinor,
          companyFunds: true,
        }),
      ).rejects.toMatchObject({ status: 409 });
      audits.length = 0;
      await payoutsFor(pendingProvider).markPaid(founder, payout.id, {
        reference: 'UTR-CF-1',
        amountConfirmedMinor: payout.netMinor,
        companyFunds: true,
      });
      expect((await db!.payout.findUnique({ where: { id: payout.id } }))?.status).toBe('PAID');
      const paid = audits.find(
        (a) => a.action === 'PAYOUT_PAID' && a.metadata?.paidFromCompanyFunds === true,
      );
      expect(paid?.metadata).toMatchObject({ providerPendingMinor: 12_000 });

      // Paying the same payout again is refused: no duplicate payment.
      await expect(
        payoutsFor(pendingProvider).markPaid(founder, payout.id, {
          reference: 'UTR-CF-2',
          amountConfirmedMinor: payout.netMinor,
          companyFunds: true,
        }),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      await db!.user.delete({ where: { id: founderId } }).catch(() => undefined);
    }
  });

  it('never advances money that was not collected, nor to an organization the Super Admin belongs to', async () => {
    if (!available) return;
    const founderId = `funds-founder2-${Date.now()}`;
    await db!.user.create({
      data: {
        id: founderId,
        email: `${founderId}@example.test`,
        passwordHash: 'x',
        fullName: 'Founder',
        roles: [Role.ADMIN, Role.SUPER_ADMIN],
        status: 'ACTIVE',
      } as never,
    });
    const founder = { id: founderId, roles: [Role.ADMIN, Role.SUPER_ADMIN] } as never;
    try {
      // Event a2 holds a booking with no captured payment at all (an earlier test sold it so):
      // company funds do not cover it, even for the Super Admin.
      const beforeA = await db!.payout.count({ where: { organizationId: w!.orgA } });
      await expect(
        payoutsFor(pendingProvider).adminGenerate(founder, w!.orgA, w!.a2, { companyFunds: true }),
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/no captured payment/),
      });
      expect(await db!.payout.count({ where: { organizationId: w!.orgA } })).toBe(beforeA);
      const before = await db!.payout.count({ where: { organizationId: w!.orgB } });

      // A member of the organization: refused even for captured, unsettled money.
      await unsettledSale(w!.b2, 9_000, w!.orgB);
      await db!.organizationMember.create({
        data: { organizationId: w!.orgB, userId: founderId, role: 'ORGANIZER_MANAGER' } as never,
      });
      await expect(
        payoutsFor(pendingProvider).adminGenerate(founder, w!.orgB, w!.b2, { companyFunds: true }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await db!.payout.count({ where: { organizationId: w!.orgB } })).toBe(before);
    } finally {
      await db!.organizationMember
        .deleteMany({ where: { userId: founderId } })
        .catch(() => undefined);
      await db!.user.delete({ where: { id: founderId } }).catch(() => undefined);
    }
  });
});
