import {
  Client,
  World,
  cleanWorld,
  loadDatabaseUrl,
  makeWorld,
  newClient,
  payoutsServiceFor,
  sell,
} from './payout-scoping.fixture';
import { PayoutsService } from './payouts.service';

/**
 * integration-real-postgres - an event still HELD when an org-wide payout is raised is paid by a
 * LATER payout, in full, exactly once.
 *
 * An org-wide payout pays the events that are ready and leaves out the ones still inside their
 * holding period. Its period ends when it is raised, and the next payout counts bookings confirmed
 * AFTER that. A held event's bookings were confirmed BEFORE it - so unless something else carries
 * them forward, the event that was not ready yet is never paid at all.
 *
 * Every figure is written out in paisa. Skips when no DB.
 */
describe('integration-real-postgres: the payout ledger pays each booking once', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let payouts: PayoutsService;
  const worlds: World[] = [];
  const owner = { id: 'held-cursor-owner', roles: [] } as never;
  const stamp = Date.now();
  let seq = 0;

  beforeAll(async () => {
    if (!url) return;
    db = newClient(url);
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      return;
    }
    payouts = payoutsServiceFor(db);
  });

  afterAll(async () => {
    if (db) {
      for (const w of worlds) await cleanWorld(db, w).catch(() => undefined);
      await db.$disconnect();
    }
  });

  const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

  async function finishEvent(eventId: string) {
    await db!.event.update({ where: { id: eventId }, data: { status: 'COMPLETED' } });
    await db!.eventSession.updateMany({
      where: { eventId },
      data: {
        startsAt: new Date(Date.now() - 7_200_000),
        endsAt: new Date(Date.now() - 3_600_000),
        status: 'COMPLETED',
      },
    });
  }

  async function markPaid(payoutId: string) {
    await db!.payout.update({
      where: { id: payoutId },
      data: { status: 'PAID', paidAt: new Date(), paidReference: `UTR-${payoutId.slice(-6)}` },
    });
  }

  it('pays the held event once it is ready, and never pays any booking twice', async () => {
    if (!available) return;
    seq += 1;
    const w = await makeWorld(db!, `hc-${stamp}-${seq}`);
    worlds.push(w);

    const ready = await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 100_000 });
    const heldA = await sell(db!, w, w.orgA, w.aLive, { subtotalMinor: 24_900 });
    const heldB = await sell(db!, w, w.orgA, w.aLive, { subtotalMinor: 69_900 });
    await tick();

    // 1. Only the finished event is paid; the live one is held.
    const [first] = await payouts.generate(owner, w.orgA);
    expect(first.netMinor).toBe(100_000);
    const firstAlloc = await db!.payoutAllocation.findMany({ where: { payoutId: first.id } });
    expect(firstAlloc.map((a: { bookingId: string }) => a.bookingId)).toEqual([ready.id]);
    await markPaid(first.id);
    await tick();

    // 2. The held event finishes and its hold passes (0 days in this fixture).
    await finishEvent(w.aLive);

    // 3. The next org-wide payout pays it: both bookings, in full.
    const second = await payouts.generate(owner, w.orgA).catch((e: Error) => e);
    expect(second).not.toBeInstanceOf(Error);
    const [p2] = second as Awaited<ReturnType<PayoutsService['generate']>>;
    expect(p2.netMinor).toBe(24_900 + 69_900);
    const secondAlloc = await db!.payoutAllocation.findMany({ where: { payoutId: p2.id } });
    expect(secondAlloc.map((a: { bookingId: string }) => a.bookingId).sort()).toEqual(
      [heldA.id, heldB.id].sort(),
    );
    await markPaid(p2.id);
    await tick();

    // 4. Asking again pays nothing more: every booking is in exactly one payout.
    const third = await payouts.generate(owner, w.orgA).catch((e: Error) => e);
    const thirdNet = Array.isArray(third) ? third.reduce((t, p) => t + p.netMinor, 0) : 0;
    expect(thirdNet).toBe(0);
    const all = await db!.payoutAllocation.findMany({
      where: { payout: { organizationId: w.orgA } },
    });
    const perBooking = new Map<string, number>();
    for (const a of all) perBooking.set(a.bookingId, (perBooking.get(a.bookingId) ?? 0) + 1);
    expect([...perBooking.values()].every((n) => n === 1)).toBe(true);
  });

  async function world() {
    seq += 1;
    const w = await makeWorld(db!, `hc-${stamp}-${seq}`);
    worlds.push(w);
    return w;
  }

  async function dispute(w: World, bookingId: string, status: string, amountMinor: number) {
    return db!.dispute.create({
      data: {
        provider: 'razorpay',
        providerDisputeId: `disp_${Math.random().toString(36).slice(2, 12)}`,
        bookingId,
        organizationId: w.orgA,
        amountMinor,
        currency: 'INR',
        status: status as never,
      },
    });
  }

  const net = (r: unknown) =>
    Array.isArray(r) ? (r as Array<{ netMinor: number }>).reduce((t, p) => t + p.netMinor, 0) : 0;

  it('holds a booking with an OPEN dispute, and pays it once the dispute is won', async () => {
    if (!available) return;
    const w = await world();
    await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 10_000 });
    const disputed = await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 5_000 });
    const d = await dispute(w, disputed.id, 'NEEDS_RESPONSE', 5_000);
    await tick();

    const [first] = await payouts.generate(owner, w.orgA);
    expect(first.netMinor).toBe(10_000);
    await markPaid(first.id);
    await tick();

    await db!.dispute.update({ where: { id: d.id }, data: { status: 'WON' } });
    const [second] = await payouts.generate(owner, w.orgA);
    expect(second.netMinor).toBe(5_000);
    await db!.dispute.delete({ where: { id: d.id } });
  });

  it('claws back a chargeback LOST after payout from the next payout, exactly once', async () => {
    if (!available) return;
    const w = await world();
    const b1 = await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 10_000 });
    await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 4_000 });
    await tick();
    const [first] = await payouts.generate(owner, w.orgA);
    expect(first.netMinor).toBe(14_000);
    await markPaid(first.id);
    await tick();

    // The buyer wins a chargeback of the whole payment (fees included: more than the sale).
    const d = await dispute(w, b1.id, 'LOST', 10_400);
    // New revenue arrives on another finished event.
    await sell(db!, w, w.orgA, w.a2, { subtotalMinor: 3_000 });
    await tick();
    const [second] = await payouts.generate(owner, w.orgA);
    // 3,000 new, less the organizer's 10,000 for the charged-back sale (capped at the sale).
    expect(second.netMinor).toBe(3_000 - 10_000);
    await markPaid(second.id);
    await tick();

    // Nothing more: the clawback is not taken twice.
    expect(net(await payouts.generate(owner, w.orgA).catch(() => []))).toBe(0);
    await db!.dispute.delete({ where: { id: d.id } });
  });

  it('a chargeback LOST before payout leaves nothing to pay for that booking', async () => {
    if (!available) return;
    const w = await world();
    const b = await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 8_000 });
    await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 2_000 });
    const d = await dispute(w, b.id, 'LOST', 8_000);
    await tick();
    const [p] = await payouts.generate(owner, w.orgA);
    expect(p.netMinor).toBe(2_000);
    const rows = await db!.payoutAllocation.findMany({
      where: { payoutId: p.id, bookingId: b.id },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].allocatedNetMinor).toBe(0);
    expect(rows[0].refundShareMinor).toBe(8_000);
    await db!.dispute.delete({ where: { id: d.id } });
  });

  it('a FAILED payout leaves its bookings owed: the next payout pays them again', async () => {
    if (!available) return;
    const w = await world();
    const b = await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 6_000 });
    await tick();
    const [first] = await payouts.generate(owner, w.orgA);
    await db!.payout.update({
      where: { id: first.id },
      data: { status: 'FAILED', failureReason: 'Account closed' },
    });
    await tick();
    const [second] = await payouts.generate(owner, w.orgA);
    expect(second.netMinor).toBe(6_000);
    const rows = await db!.payoutAllocation.findMany({ where: { payoutId: second.id } });
    expect(rows.map((r: { bookingId: string }) => r.bookingId)).toEqual([b.id]);
  });

  it('two generates at the same moment make one payout, never two', async () => {
    if (!available) return;
    const w = await world();
    await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 7_000 });
    await sell(db!, w, w.orgA, w.a2, { subtotalMinor: 1_000 });
    await tick();
    const results = await Promise.allSettled([
      payouts.generate(owner, w.orgA),
      payouts.generate(owner, w.orgA),
    ]);
    const made = await db!.payout.findMany({ where: { organizationId: w.orgA } });
    expect(made).toHaveLength(1);
    expect(made[0].netMinor).toBe(8_000);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  it('tells the owners a settlement is ready, after it is written, with its figures', async () => {
    if (!available) return;
    const w = await world();
    await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 24_900 });
    await sell(db!, w, w.orgA, w.a2, { subtotalMinor: 69_900, organizerFeeMinor: 1_398 });
    await tick();
    const notify = jest.fn().mockResolvedValue(1);
    const base = payoutsServiceFor(db!) as unknown as Record<string, unknown>;
    const withAudience = new PayoutsService(
      db as never,
      base.access as never,
      base.audit as never,
      base.settings as never,
      undefined,
      undefined,
      { notifyOrganizationOwners: notify } as never,
    );
    const [p] = await withAudience.generateAutomatically(w.orgA, new Date(Date.now() + 86_400_000));
    expect(p.status).toBe('SCHEDULED');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(notify).toHaveBeenCalledTimes(1);
    const [orgId, type, payload] = notify.mock.calls[0];
    expect(orgId).toBe(w.orgA);
    expect(type).toBe('PAYOUT_READY');
    expect(payload).toMatchObject({
      payoutId: p.id,
      amountMinor: 24_900 + 69_900 - 1_398,
      currency: 'INR',
      bookingCount: 2,
      automatic: true,
    });
    expect(String(payload.eventTitles)).toMatch(/Scope a1 .*Scope a2|Scope a2 .*Scope a1/);
  });
});
