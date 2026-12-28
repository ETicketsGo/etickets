import { Role } from '@eticketsgo/shared-types';
import {
  Client,
  World,
  cleanWorld,
  loadDatabaseUrl,
  makeWorld,
  newClient,
  sell,
} from './payout-scoping.fixture';
import { PayoutsService } from './payouts.service';
import { PayoutSettingsService } from './payout-settings.service';

/**
 * integration-real-postgres - holding periods per organizer and per event, and the early
 * release: a super admin may shorten a hold (with a reason, audited), it changes WHEN money may
 * be settled and nothing else, and a payout holding early-released money is not recorded paid
 * until the payment provider has settled every payment in it.
 *
 * The world's finished events ended a day ago; the platform hold here is the default 7 days, so
 * without an override everything is held.
 */
describe('integration-real-postgres: payout holding-period overrides', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let w: World | undefined;
  const audits: Array<{ action: string; metadata?: Record<string, unknown> }> = [];
  const superAdmin = { id: 'hold-super', roles: [Role.SUPER_ADMIN] } as never;
  const admin = { id: 'hold-admin', roles: [Role.ADMIN] } as never;
  const owner = { id: 'hold-owner', roles: [] } as never;

  const settingsFor = (client: Client) =>
    new PayoutSettingsService(
      client as never,
      { record: async (a: never) => void audits.push(a) } as never,
      { get: () => undefined } as never,
    );
  const payoutsFor = (client: Client, funds?: unknown) =>
    new PayoutsService(
      client as never,
      { assertMember: async () => undefined } as never,
      { record: async (a: never) => void audits.push(a) } as never,
      settingsFor(client),
      undefined,
      undefined,
      undefined,
      funds as never,
    );

  beforeAll(async () => {
    if (!url) return;
    db = newClient(url);
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      /* skipped */
    }
    if (available) w = await makeWorld(db, `hold-${Date.now()}`);
  });
  afterAll(async () => {
    if (db) {
      if (w) await cleanWorld(db, w).catch(() => undefined);
      await db.$disconnect();
    }
  });

  it('refuses holds above 30 days, early release without a super admin or without a reason', async () => {
    if (!available) return;
    const s = settingsFor(db!);
    await expect(s.setEventHold(superAdmin, w!.a1, 31, 'a long enough reason')).rejects.toThrow(
      /0 to 30/,
    );
    await expect(s.setEventHold(superAdmin, w!.a1, 0, 'short')).rejects.toThrow(/why/i);
    await expect(
      s.setEventHold(admin, w!.a1, 0, 'organizer asked for early payment'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(s.update(superAdmin, w!.orgA, { holdDays: 45 })).rejects.toThrow(/0 to 30/);
    await expect(
      s.update(admin, w!.orgA, { holdDays: 2, reason: 'a fine reason here' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(s.update(superAdmin, w!.orgA, { holdDays: 2 })).rejects.toThrow(/why/i);
    // Longer than the platform's is not an early release: an admin may set it, still audited.
    const longer = await s.setEventHold(admin, w!.a2, 14, 'venue dispute window is longer');
    expect(longer).toMatchObject({ holdDays: 14, source: 'event', earlyRelease: false });
    const ev = await db!.event.findUnique({ where: { id: w!.a1 } });
    expect(ev?.payoutHoldDays).toBeNull();
  });

  it('an event released early is settled on its own; the rest of the organizer stays held', async () => {
    if (!available) return;
    const a1 = await sell(db!, w!, w!.orgA, w!.a1, { subtotalMinor: 24_900 });
    await sell(db!, w!, w!.orgA, w!.a2, { subtotalMinor: 69_900 });
    const svc = payoutsFor(db!);

    // Standard 7-day terms: nothing to settle yet, both events listed as held with a date.
    await expect(svc.generate(owner, w!.orgA)).rejects.toBeTruthy();

    const set = await settingsFor(db!).setEventHold(
      superAdmin,
      w!.a1,
      0,
      'first live event, owner approved paying after the show',
    );
    expect(set).toMatchObject({ holdDays: 0, source: 'event', earlyRelease: true });
    const audit = audits.filter((a) => a.action === 'PAYOUT_HOLD_OVERRIDE_SET').at(-1);
    expect(audit?.metadata).toMatchObject({
      after: { holdDays: 0 },
      earlyRelease: true,
      platformHoldDays: 7,
    });

    const [p] = await svc.generate(owner, w!.orgA);
    const alloc = await db!.payoutAllocation.findMany({ where: { payoutId: p.id } });
    expect(alloc.map((x: { bookingId: string }) => x.bookingId)).toEqual([a1.id]);
    expect(p.netMinor).toBe(24_900);
    // Generating again finds nothing new: the early release does not pay twice.
    await expect(svc.generate(owner, w!.orgA)).rejects.toBeTruthy();
  });

  it('mark paid refuses early-released money until the provider has settled it', async () => {
    if (!available) return;
    const payout = await db!.payout.findFirstOrThrow({
      where: { organizationId: w!.orgA },
      orderBy: { createdAt: 'desc' },
    });
    // The provider has not settled it yet: no recorded evidence for the payout's payments.
    const allocated = await db!.payoutAllocation.findMany({
      where: { payoutId: payout.id, subtotalMinor: { gt: 0 } },
      select: { bookingId: true },
    });
    const payments = await db!.payment.findMany({
      where: { bookingId: { in: allocated.map((a: { bookingId: string }) => a.bookingId) } },
      select: { id: true, amountMinor: true },
    });
    expect(payments.length).toBeGreaterThan(0);
    await db!.paymentProviderSettlement.deleteMany({
      where: { paymentId: { in: payments.map((p: { id: string }) => p.id) } },
    });
    // Asked again at payment, the provider still says pending (writes nothing).
    const asked: string[][] = [];
    const pending = {
      refreshPayments: async (ids: string[]) => {
        asked.push(ids);
      },
    };
    await expect(
      payoutsFor(db!, pending).markPaid(superAdmin, payout.id, { reference: 'UTR1' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(asked).toHaveLength(1);
    expect([...asked[0]].sort()).toEqual(payments.map((p: { id: string }) => p.id).sort());
    const refused = audits.filter(
      (a) =>
        a.action === 'PAYOUT_PAID' && a.metadata?.reasonCode === 'EARLY_RELEASE_FUNDS_NOT_SETTLED',
    );
    expect(refused).toHaveLength(1);
    // No funds service at all: nothing can be checked, so it is refused too.
    await expect(payoutsFor(db!).markPaid(superAdmin, payout.id, {})).rejects.toMatchObject({
      status: 409,
    });
    expect((await db!.payout.findUnique({ where: { id: payout.id } }))?.status).not.toBe('PAID');
    // The provider settles: asking records the evidence, the guard steps aside and the ordinary
    // checks run (the fixture's account is verified), so the payout is recorded paid - once.
    const settled = {
      refreshPayments: async (ids: string[]) => {
        await db!.paymentProviderSettlement.createMany({
          data: payments
            .filter((p: { id: string }) => ids.includes(p.id))
            .map((p: { id: string; amountMinor: number }) => ({
              paymentId: p.id,
              provider: 'razorpay',
              settlementRef: 'setl_early_1',
              amountMinor: p.amountMinor,
              source: 'RAZORPAY_RECON',
            })),
        });
      },
    };
    await payoutsFor(db!, settled).markPaid(superAdmin, payout.id, { reference: 'UTR-EARLY-1' });
    expect((await db!.payout.findUnique({ where: { id: payout.id } }))?.status).toBe('PAID');
    await expect(
      payoutsFor(db!, settled).markPaid(superAdmin, payout.id, { reference: 'UTR-EARLY-1' }),
    ).rejects.toBeTruthy();
  });

  it('the held list says when each event becomes payable and why', async () => {
    if (!available) return;
    await settingsFor(db!).setEventHold(superAdmin, w!.a2, 3, 'organizer requested a shorter hold');
    const summary = await payoutsFor(db!).summary(owner, w!.orgA);
    const held = summary.heldRevenue;
    const a2 = held.find((h) => h.eventId === w!.a2);
    expect(a2).toMatchObject({
      holdDays: 3,
      holdSource: 'event',
      holdReason: 'organizer requested a shorter hold',
    });
    // Ended a day ago + 3 days = about two days from now.
    const inDays = (new Date(a2!.payableFrom).getTime() - Date.now()) / 86_400_000;
    expect(inDays).toBeGreaterThan(1.9);
    expect(inDays).toBeLessThan(2.1);
    // An event with NO override of its own, ended a day ago, is still listed as held (a NULL
    // override must not make the held filter unknown - see payableEventFilter).
    await db!.event.update({ where: { id: w!.a2 }, data: { payoutHoldDays: null } });
    const again = (await payoutsFor(db!).summary(owner, w!.orgA)).heldRevenue;
    expect(again.find((h) => h.eventId === w!.a2)).toMatchObject({
      holdDays: 7,
      holdSource: 'terms',
      holdReason: null,
    });
    // Taking back a1's early release after its booking was paid out puts the event under the
    // 7-day hold again - but its money is in a payout, so it is not listed as held as well.
    await db!.event.update({ where: { id: w!.a1 }, data: { payoutHoldDays: null } });
    const third = (await payoutsFor(db!).summary(owner, w!.orgA)).heldRevenue;
    expect(third.find((h) => h.eventId === w!.a1)).toBeUndefined();
  });

  it('a cancelled event stays out of payouts once archived; an ordinary archived one is paid', async () => {
    if (!available) return;
    // Review of #793: a buyer's kept cancellation fee left a CONFIRMED-looking revenue line on a
    // cancelled event; archiving it must not turn that into the organizer's payout.
    const kept = await sell(db!, w!, w!.orgB, w!.b1, { subtotalMinor: 5_000 });
    const ordinary = await sell(db!, w!, w!.orgB, w!.b2, { subtotalMinor: 7_000 });
    const s = settingsFor(db!);
    await s.setEventHold(superAdmin, w!.b1, 0, 'test: release so only the cancel rule decides');
    await s.setEventHold(superAdmin, w!.b2, 0, 'test: release so only the cancel rule decides');
    const now = new Date();
    await db!.event.update({
      where: { id: w!.b1 },
      data: { status: 'ARCHIVED', archivedAt: now, cancelledAt: now },
    });
    await db!.event.update({ where: { id: w!.b2 }, data: { status: 'ARCHIVED', archivedAt: now } });

    const summary = await payoutsFor(db!).summary(owner, w!.orgB);
    // Not promised as held either: it is never coming.
    expect(summary.heldRevenue.find((h) => h.eventId === w!.b1)).toBeUndefined();
    // Still reported, on the "cancelled" line of what was not paid out.
    expect(summary.currencies.reduce((t, c) => t + c.cancelled, 0)).toBeGreaterThan(0);

    const [p] = await payoutsFor(db!).generate(owner, w!.orgB);
    const alloc = await db!.payoutAllocation.findMany({ where: { payoutId: p.id } });
    const ids = alloc.map((x: { bookingId: string }) => x.bookingId);
    expect(ids).toContain(ordinary.id);
    expect(ids).not.toContain(kept.id);
  });
});
