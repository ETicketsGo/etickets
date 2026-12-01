import { Role } from '@eticketsgo/shared-types';
import {
  type Client,
  type World,
  cleanWorld,
  loadDatabaseUrl,
  makeWorld,
  newClient,
  refund,
  sell,
} from './payout-scoping.fixture';
import { PayoutsService } from './payouts.service';

/**
 * integration-real-postgres: recording a payment ALREADY made to an organizer outside the console.
 *
 * The Stitch and Spills case in miniature: the shows are over, the owner has paid the organizer by
 * PhonePe, and the provider has settled only some of the buyers' payments. Ordinary preparation is
 * still refused for unsettled money; recording the external payment is allowed, claims exactly the
 * bookings it covered, leaves the provider evidence alone, and is never paid again.
 */
describe('integration-real-postgres: external payouts', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let w: World | undefined;
  const audits: Array<{ action: string; metadata?: Record<string, unknown> }> = [];
  const superAdmin = { id: 'ext-super', roles: [Role.SUPER_ADMIN] } as never;
  const admin = { id: 'ext-admin', roles: [Role.ADMIN] } as never;
  const owner = { id: 'ext-owner', roles: [] } as never;
  let holdDays = 0;
  let refNo = 0;

  const service = () =>
    new PayoutsService(
      db as never,
      { assertMember: async () => undefined } as never,
      {
        record: async (a: never) => void audits.push(a),
        recordInTransaction: async (tx: Client, a: { action: string }) => {
          audits.push(a);
          await tx.auditLog.create({
            data: { action: a.action, entityType: 'Payout', metadata: {} },
          });
        },
      } as never,
      {
        effectiveFor: async () => ({
          holdDays,
          minPayoutMinor: {},
          source: { holdDays: 'default', minPayoutMinor: 'default' },
        }),
      } as never,
      undefined,
      undefined,
      undefined,
      // The provider is asked and says "still pending": it writes nothing.
      { refreshPayments: async () => undefined } as never,
    );

  /** A sale whose payment Razorpay captured and has NOT settled. */
  async function pendingSale(eventId: string, subtotalMinor: number) {
    const booking = await sell(db!, w!, w!.orgA, eventId, { subtotalMinor }, { payment: false });
    await db!.payment.create({
      data: {
        bookingId: booking.id,
        provider: 'razorpay',
        status: 'SUCCEEDED',
        amountMinor: subtotalMinor,
        currency: 'INR',
        providerRef: `pay_ext_${booking.id}`,
        paidAt: new Date(),
      },
    });
    return booking;
  }

  async function receipt(by = 'ext-super') {
    const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(32)]);
    return service().uploadExternalReceipt({ id: by, roles: [Role.SUPER_ADMIN] } as never, {
      buffer: png,
      originalname: 'phonepe receipt.png',
    });
  }

  async function input(bookingIds: string[], amountMinor: number, extra: object = {}) {
    refNo += 1;
    return {
      currency: 'INR',
      bookingIds,
      amountMinor,
      method: 'PHONEPE' as const,
      reference: `T2611${Date.now()}${refNo}`,
      paidAt: new Date(Date.now() - 3_600_000).toISOString(),
      fundingSource: 'OWNER_FUNDED' as const,
      beneficiaryName: 'Stitch Organizer',
      beneficiaryAccount: '9876543210',
      reason: 'Organizer needed funds for the venue and materials.',
      receiptId: (await receipt()).id,
      attestation: true as const,
      ...extra,
    };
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
    if (available) w = await makeWorld(db, `ext-${Date.now()}`);
  });
  afterAll(async () => {
    if (db) {
      if (w) {
        await cleanWorld(db, w).catch(() => undefined);
      }
      await db.externalPayoutReceipt
        .deleteMany({ where: { uploadedById: { startsWith: 'ext-' }, record: null } })
        .catch(() => undefined);
      await db.$disconnect();
    }
  });

  it('records a full payment made while the provider has settled only part, and never pays it again', async () => {
    if (!available) return;
    const b1 = await sell(db!, w!, w!.orgA, w!.a1, { subtotalMinor: 24_900 }); // settled
    const b2 = await pendingSale(w!.a1, 24_900);
    const b3 = await pendingSale(w!.a1, 69_900);

    // Ordinary preparation is still refused: the provider has not paid for all of it.
    await expect(service().adminGenerate(superAdmin, w!.orgA, w!.a1)).rejects.toMatchObject({
      status: 409,
      details: { reason: 'PROVIDER_FUNDS_PENDING' },
    });
    const summary = await service().summaryFor(w!.orgA, w!.a1);
    const inr = summary.currencies.find((c) => c.currency === 'INR')!;
    expect(inr.net).toBe(119_700);
    expect(inr.ready).toBe(0);
    expect(inr.funds).toMatchObject({ proven: false, settledCount: 1, paymentCount: 3 });
    expect(inr.funds?.expectedBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const candidates = await service().externalCandidates(w!.orgA, 'INR');
    const mine = candidates.lines.filter((l) => [b1.id, b2.id, b3.id].includes(l.bookingId));
    expect(mine).toHaveLength(3);
    expect(mine.filter((l) => l.providerFunds === 'PENDING')).toHaveLength(2);

    // Counted for THIS test's bookings only: other suites write evidence to the same database
    // concurrently, and a global count moved under them.
    const evidence = () =>
      db!.paymentProviderSettlement.count({
        where: { payment: { bookingId: { in: [b1.id, b2.id, b3.id] } } },
      });
    const evidenceBefore = await evidence();
    expect(evidenceBefore).toBe(1);
    audits.length = 0;
    const recorded = await service().recordExternal(
      superAdmin,
      w!.orgA,
      await input([b1.id, b2.id, b3.id], 119_700),
    );
    expect(recorded).toMatchObject({ status: 'PAID', origin: 'EXTERNAL', netMinor: 119_700 });
    expect(recorded.external).toMatchObject({
      method: 'PHONEPE',
      fundingSource: 'OWNER_FUNDED',
      beneficiaryAccount: 'xxxx3210',
    });
    expect(recorded.allocations).toHaveLength(3);
    // Recording is not settlement: the provider still owes the platform the pending two.
    expect(await evidence()).toBe(evidenceBefore);
    expect(recorded.funds).toMatchObject({ proven: false, waitingMinor: 94_800 });
    expect(audits.map((a) => a.action)).toContain('PAYOUT_RECORDED_EXTERNAL');

    // Nothing is outstanding: no candidate, no preparation, no automatic run.
    const after = await service().externalCandidates(w!.orgA, 'INR');
    expect(after.lines.filter((l) => [b1.id, b2.id, b3.id].includes(l.bookingId))).toHaveLength(0);
    await expect(service().generateAutomatically(w!.orgA, new Date())).rejects.toMatchObject({
      status: 409,
    });
    const s2 = (await service().summaryFor(w!.orgA, w!.a1)).currencies.find(
      (c) => c.currency === 'INR',
    )!;
    expect(s2).toMatchObject({ net: 0, paid: 119_700, paidExternally: 119_700 });

    // The same bookings again, or the same reference again, are refused.
    await expect(
      service().recordExternal(superAdmin, w!.orgA, await input([b1.id], 24_900)),
    ).rejects.toMatchObject({ status: 409, details: { reason: 'BOOKINGS_NOT_OUTSTANDING' } });
    const again = await input([b1.id], 24_900);
    const first = await db!.externalPayoutRecord.findUniqueOrThrow({
      where: { payoutId: recorded.id },
    });
    await expect(
      service().recordExternal(superAdmin, w!.orgA, {
        ...again,
        reference: ` ${first.reference.slice(0, 4)}-${first.reference.slice(4).toLowerCase()} `,
      }),
    ).rejects.toMatchObject({ status: 409, details: { reason: 'DUPLICATE_REFERENCE' } });

    // The evidence cannot be edited.
    await expect(
      db!.externalPayoutRecord.update({
        where: { payoutId: recorded.id },
        data: { reference: 'CHANGED' },
      }),
    ).rejects.toThrow(/immutable/);

    // An owner-funded advance is reimbursed once.
    const paidBack = await service().recordExternalReimbursement(superAdmin, recorded.id, {
      reference: 'NEFT-REIMB-1',
      reimbursedAt: new Date().toISOString(),
    });
    expect(paidBack.external?.reimbursedAt).toBeTruthy();
    await expect(
      service().recordExternalReimbursement(superAdmin, recorded.id, {
        reference: 'NEFT-REIMB-2',
        reimbursedAt: new Date().toISOString(),
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('records a partial payment against chosen bookings; the rest waits for the provider as before', async () => {
    if (!available) return;
    const paidOut = await pendingSale(w!.a2, 50_000);
    const rest = await pendingSale(w!.a2, 30_000);

    // More than the chosen bookings are owed: refused as overpayment, nothing written.
    await expect(
      service().recordExternal(superAdmin, w!.orgA, await input([paidOut.id], 60_000)),
    ).rejects.toMatchObject({ status: 409, details: { reason: 'OVERPAYMENT' } });
    // Less: refused as a mismatch (a partial payment names only what it covered).
    await expect(
      service().recordExternal(superAdmin, w!.orgA, await input([paidOut.id], 40_000)),
    ).rejects.toMatchObject({ status: 409, details: { reason: 'AMOUNT_MISMATCH' } });

    const partial = await service().recordExternal(
      superAdmin,
      w!.orgA,
      await input([paidOut.id], 50_000, { method: 'UPI', fundingSource: 'COMPANY' }),
    );
    expect(partial.netMinor).toBe(50_000);
    await expect(
      service().recordExternalReimbursement(superAdmin, partial.id, {
        reference: 'X-1',
        reimbursedAt: new Date().toISOString(),
      }),
    ).rejects.toMatchObject({ status: 409 });

    // The remainder is still unsettled: ordinary preparation is refused as before.
    await expect(service().adminGenerate(superAdmin, w!.orgA, w!.a2)).rejects.toMatchObject({
      details: { reason: 'PROVIDER_FUNDS_PENDING' },
    });
    // The provider settles the remainder: it is prepared on its own, without the paid booking.
    const pay = await db!.payment.findFirstOrThrow({ where: { bookingId: rest.id } });
    await db!.paymentProviderSettlement.create({
      data: {
        paymentId: pay.id,
        provider: 'razorpay',
        settlementRef: 'setl_ext_rest',
        amountMinor: pay.amountMinor,
        source: 'RAZORPAY_RECON',
      },
    });
    const [prepared] = await service().adminGenerate(superAdmin, w!.orgA, w!.a2);
    expect(prepared.netMinor).toBe(30_000);
    const allocated = await db!.payoutAllocation.findMany({ where: { payoutId: prepared.id } });
    expect(allocated.map((a: { bookingId: string }) => a.bookingId)).toEqual([rest.id]);
  });

  it('takes a refund after an external payment off the next payout, and allows an advance inside the hold', async () => {
    if (!available) return;
    // A refund on a booking already paid externally comes back as a clawback.
    const paid = await db!.payoutAllocation.findFirstOrThrow({
      where: { payout: { organizationId: w!.orgA, origin: 'EXTERNAL' }, eventId: w!.a1 },
      orderBy: { allocatedNetMinor: 'desc' },
    });
    await refund(db!, w!.orgA, paid.bookingId, 10_000);
    const [clawback] = await service().adminGenerate(superAdmin, w!.orgA, w!.a1);
    expect(clawback.netMinor).toBe(-10_000);

    // A 7-day hold: the event finished a day ago, so a prepared payout must wait - but a
    // payment the owner already made inside the hold is recorded as an advance.
    holdDays = 7;
    try {
      const b = await sell(db!, w!, w!.orgA, w!.a1, { subtotalMinor: 12_000 });
      const candidates = await service().externalCandidates(w!.orgA, 'INR');
      expect(candidates.lines.find((l) => l.bookingId === b.id)).toMatchObject({
        holdPassed: false,
        providerFunds: 'SETTLED',
      });
      const advance = await service().recordExternal(
        superAdmin,
        w!.orgA,
        await input([b.id], 12_000, { method: 'IMPS' }),
      );
      expect(advance.status).toBe('PAID');
    } finally {
      holdDays = 0;
    }
  });

  it("is refused to anyone but a Super Admin, to the organizer's own members, and without the attestation", async () => {
    if (!available) return;
    const b = await sell(db!, w!, w!.orgA, w!.a2, { subtotalMinor: 5_000 });
    await expect(
      service().recordExternal(admin, w!.orgA, await input([b.id], 5_000)),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      service().uploadExternalReceipt(admin, { buffer: Buffer.from('x') }),
    ).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      service().recordExternal(superAdmin, w!.orgA, {
        ...(await input([b.id], 5_000)),
        attestation: false as never,
      }),
    ).rejects.toMatchObject({ status: 400 });
    // A receipt that is not a PDF or picture is refused.
    await expect(
      service().uploadExternalReceipt(superAdmin, { buffer: Buffer.from('not a receipt') }),
    ).rejects.toMatchObject({ status: 400 });
    // A future payment date is refused.
    await expect(
      service().recordExternal(
        superAdmin,
        w!.orgA,
        await input([b.id], 5_000, { paidAt: new Date(Date.now() + 86_400_000).toISOString() }),
      ),
    ).rejects.toMatchObject({ status: 400 });

    const user = await db!.user.create({
      data: {
        email: `ext-member-${Date.now()}@example.test`,
        fullName: 'Member',
        passwordHash: 'x',
      },
    });
    await db!.organizationMember.create({
      data: { organizationId: w!.orgA, userId: user.id, role: 'ORGANIZER_OWNER' },
    });
    try {
      const memberAdmin = { id: user.id, roles: [Role.SUPER_ADMIN] } as never;
      const r = await service().uploadExternalReceipt(memberAdmin, {
        buffer: Buffer.from('%PDF-1.4 receipt'),
      });
      await expect(
        service().recordExternal(memberAdmin, w!.orgA, {
          ...(await input([b.id], 5_000)),
          receiptId: r.id,
        }),
      ).rejects.toMatchObject({ status: 403, details: { rule: 'MEMBER_CANNOT_PAY' } });
    } finally {
      await db!.organizationMember.deleteMany({ where: { userId: user.id } });
      await db!.user.delete({ where: { id: user.id } });
    }
    // Nothing above wrote a payout for this booking.
    expect(await db!.payoutAllocation.count({ where: { bookingId: b.id } })).toBe(0);
    void owner;
  });
});
