import { AuditService } from '../audit/audit.service';
import { EventsService } from '../events/events.service';
import { FinanceOverviewService } from '../payouts/finance-overview.service';
import type { ProcessingFeeLookup } from '../payments/provider/payment-provider.interface';
import { PayoutsService } from '../payouts/payouts.service';
import { ShowsService } from '../shows/shows.service';
import {
  Client,
  World,
  cleanWorld,
  loadDatabaseUrl,
  makeWorld,
  newClient,
  payoutsServiceFor,
  sell,
  settledPayment,
} from '../payouts/payout-scoping.fixture';
import { CancellationCostService } from './cancellation-cost.service';

/**
 * integration-real-postgres - WHO bears the processing fee the provider keeps on a cancellation
 * (owner rules 2026-12-13), through the real cancel paths:
 *   a) the organizer cancels (`EventsService.cancelEvent`, `ShowsService.cancelShow`) -> organizer;
 *   b) an admin cancels, the organizer's fault (`adminCancelEvent`)                   -> organizer;
 *   c) an admin cancels, ETicketsGo's fault                                           -> ETicketsGo;
 *   d) an admin cancels for another reason and picks the bearer                       -> the pick;
 *   and a cancellation with no recorded decision -> UNDECIDED: held, then decided once.
 *
 * Each case cancels for real (the decision is written by the cancel path), then completes the
 * buyers' refunds as `RefundsService` writes them (100% back: Rs 100 ticket + Rs 3 fees), runs the
 * real cost sweep against a stub provider that states Rs 2.36, and the real payout writer and
 * finance overview. Every expected figure is written out in paise. Skips when no DB.
 */
describe('integration-real-postgres: who bears a cancellation processing fee', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let payouts: PayoutsService;
  let costs: CancellationCostService;
  let events: EventsService;
  let shows: ShowsService;
  let overview: FinanceOverviewService;
  const worlds: World[] = [];
  const userIds: string[] = [];
  const stamp = Date.now();
  let seq = 0;
  const owner = { id: 'resp-itest-owner', roles: [] } as never;
  let admin: { id: string; roles: string[] };
  let organizerUser: { id: string; roles: string[] };

  const payments = {
    providerProcessingFee: async (): Promise<ProcessingFeeLookup> => ({
      kind: 'KNOWN',
      feeMinor: 236,
      taxMinor: 36,
      currency: 'INR',
      source: 'razorpay_payment_fee',
    }),
  };

  const guard = () => {
    if (!available) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] test skipped - DB unavailable');
      return false;
    }
    return true;
  };

  async function newWorld() {
    seq += 1;
    const w = await makeWorld(db!, `resp-${stamp}-${seq}`);
    worlds.push(w);
    return w;
  }

  async function user(tag: string, roles: string[]) {
    const u = await db!.user.create({
      data: {
        email: `resp-${tag}-${stamp}-${seq}@test.invalid`,
        fullName: `Resp ${tag}`,
        passwordHash: 'not-a-real-hash',
        roles: roles as never,
      },
    });
    userIds.push(u.id);
    return { id: u.id, roles };
  }

  /**
   * A date on `eventId` with `n` paid Rs 100 bookings (+ Rs 3 buyer fees each). In three days by
   * default (an event cancel takes only dates still to come); `past` for a date of a finished
   * event, so the rest of that event stays payable (a started show can still be cancelled).
   */
  async function futureDateWithSales(w: World, eventId: string, n: number, past = false) {
    const start = Date.now() + (past ? -2 : 3) * 86_400_000;
    const session = await db!.eventSession.create({
      data: {
        eventId,
        startsAt: new Date(start),
        endsAt: new Date(start + 7_200_000),
        status: 'SCHEDULED',
      },
    });
    const bookings: string[] = [];
    for (let i = 0; i < n; i += 1) {
      const b = await sell(db!, w, w.orgA, eventId, { subtotalMinor: 10_000 }, { payment: false });
      await db!.booking.update({
        where: { id: b.id },
        data: { eventSessionId: session.id, bookingFeeMinor: 300, totalMinor: 10_300 },
      });
      await settledPayment(db!, b);
      bookings.push(b.id);
    }
    return { sessionId: session.id, bookings };
  }

  /** The buyers' refunds completed, exactly as `RefundsService` writes a cancellation refund. */
  async function completeRefunds(w: World, bookingIds: string[]) {
    for (const bookingId of bookingIds) {
      await db!.refund.create({
        data: {
          bookingId,
          organizationId: w.orgA,
          amountMinor: 10_300,
          platformFeeRefundedMinor: 300,
          sessionCancelled: true,
          status: 'COMPLETED',
          reason: 'resp-itest',
        },
      });
    }
    await costs.sweep();
  }

  const costRows = (w: World) =>
    db!.cancellationProcessingCost.findMany({
      where: { organizationId: w.orgA },
      orderBy: { createdAt: 'asc' },
    });
  const payoutNets = async (w: World) =>
    (
      await db!.payout.findMany({
        where: { organizationId: w.orgA },
        orderBy: { createdAt: 'asc' },
      })
    ).map((p: { netMinor: number }) => p.netMinor);
  const inr = async (w: World) =>
    (await overview.overview(new Date(), [w.orgA])).currencies.find(
      (c: { currency: string }) => c.currency === 'INR',
    )!;

  beforeAll(async () => {
    if (!url) return;
    db = newClient(url);
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      return;
    }
    const audit = new AuditService(db as never);
    const allowAll = { assertMember: async () => undefined } as never;
    const cfg = { get: () => 15 } as never;
    shows = new ShowsService(db as never, allowAll, audit, cfg);
    events = new EventsService(
      db as never,
      allowAll,
      audit,
      { notifyOrganizationOwners: async () => undefined } as never,
      cfg,
      shows,
      {} as never,
    );
    payouts = payoutsServiceFor(db);
    costs = new CancellationCostService(db as never, payments as never, audit);
    overview = new FinanceOverviewService(db as never);
    admin = await user('admin', ['ADMIN']);
    organizerUser = await user('owner', []);
  }, 60_000);

  afterAll(async () => {
    if (!db || !available) return;
    for (const w of worlds) await cleanWorld(db, w);
    await db.auditLog.deleteMany({ where: { actorUserId: { in: userIds } } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.$disconnect();
  }, 60_000);

  it('(a) the organizer cancels the event: recorded as theirs, Rs 2.36 each charged, payout -Rs 4.72', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const { sessionId, bookings } = await futureDateWithSales(w, w.aLive, 2);
    await events.cancelEvent(organizerUser as never, w.aLive, 'The artist is unwell');

    const session = await db!.eventSession.findUniqueOrThrow({ where: { id: sessionId } });
    expect(session).toMatchObject({
      status: 'CANCELLED',
      cancellationResponsibility: 'ORGANIZER_CANCELLED',
      cancellationCostBearer: 'ORGANIZER',
      cancelledByUserId: organizerUser.id,
    });
    expect(await db!.event.findUniqueOrThrow({ where: { id: w.aLive } })).toMatchObject({
      status: 'CANCELLED',
      cancellationResponsibility: 'ORGANIZER_CANCELLED',
    });

    await completeRefunds(w, bookings);
    const rows = await costRows(w);
    expect(
      rows.map((r: { status: string; amountMinor: number }) => [r.status, r.amountMinor]),
    ).toEqual([
      ['CHARGED', 236],
      ['CHARGED', 236],
    ]);
    expect(rows[0]).toMatchObject({
      costBearer: 'ORGANIZER',
      responsibility: 'ORGANIZER_CANCELLED',
    });
    await payouts.generate(owner, w.orgA);
    // A cancelled event never pays its revenue out; the organizer owes only the actual fees.
    expect(await payoutNets(w)).toEqual([-472]);
    const c = await inr(w);
    expect(c.cancellationProcessingMinor).toBe(472);
    expect(c.cancellationProcessingAbsorbedMinor).toBe(0);
  });

  it('(a2) the organizer cancels one date of an event that goes on: payout Rs 500 - Rs 2.36', async () => {
    if (!guard()) return;
    const w = await newWorld();
    await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 50_000 });
    const { sessionId, bookings } = await futureDateWithSales(w, w.a1, 1, true);
    await shows.cancelShow(organizerUser as never, sessionId, 'Screen broken');
    expect(await db!.eventSession.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({
      cancellationResponsibility: 'ORGANIZER_CANCELLED',
      cancellationCostBearer: 'ORGANIZER',
    });
    await completeRefunds(w, bookings);
    await payouts.generate(owner, w.orgA);
    // Rs 500 sale + Rs 100 sale - Rs 100 back - Rs 2.36 the provider kept.
    expect(await payoutNets(w)).toEqual([50_000 + 10_000 - 10_000 - 236]);
  });

  it('(b) admin, organizer at fault: the organizer bears it, exactly as (a)', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const { sessionId, bookings } = await futureDateWithSales(w, w.aLive, 2);
    await events.adminCancelEvent(admin as never, w.aLive, {
      responsibility: 'ADMIN_ORGANIZER_FAULT',
      reason: 'The organizer did not secure the venue permit',
    });
    expect(await db!.eventSession.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({
      status: 'CANCELLED',
      cancellationResponsibility: 'ADMIN_ORGANIZER_FAULT',
      cancellationCostBearer: 'ORGANIZER',
      cancelledByUserId: admin.id,
      cancellationReason: 'The organizer did not secure the venue permit',
    });
    await completeRefunds(w, bookings);
    expect((await costRows(w)).map((r: { status: string }) => r.status)).toEqual([
      'CHARGED',
      'CHARGED',
    ]);
    await payouts.generate(owner, w.orgA);
    expect(await payoutNets(w)).toEqual([-472]);
    const audit = await db!.auditLog.findFirstOrThrow({
      where: { entityId: w.aLive, action: 'EVENT_CANCELLED' },
    });
    expect(audit.metadata).toMatchObject({
      by: 'PLATFORM',
      responsibility: 'ADMIN_ORGANIZER_FAULT',
      costBearer: 'ORGANIZER',
    });
  });

  it('(c) admin, ETicketsGo at fault: absorbed, still recorded, never charged; reported as the platform cost', async () => {
    if (!guard()) return;
    const w = await newWorld();
    // An organizer-pays booking too: its organizer fee comes back, so the organizer nets zero.
    const { bookings } = await futureDateWithSales(w, w.aLive, 2);
    await events.adminCancelEvent(admin as never, w.aLive, {
      responsibility: 'ADMIN_PLATFORM_FAULT',
      reason: 'Our checkout outage sold tickets twice',
    });
    await completeRefunds(w, bookings);
    const rows = await costRows(w);
    expect(
      rows.map((r: { status: string; costBearer: string; amountMinor: number }) => [
        r.status,
        r.costBearer,
        r.amountMinor,
      ]),
    ).toEqual([
      ['ABSORBED', 'PLATFORM', 236],
      ['ABSORBED', 'PLATFORM', 236],
    ]);
    // Nothing of the organizer's to settle at all: no payout is raised.
    await expect(payouts.generate(owner, w.orgA)).rejects.toMatchObject({ status: 409 });
    expect(await payoutNets(w)).toEqual([]);
    const c = await inr(w);
    expect(c.cancellationProcessingMinor).toBe(0);
    expect(c.cancellationProcessingAbsorbedMinor).toBe(472);
    expect(c.cancellationProcessingPending).toBe(0);
    // The organizer's summary counts no cost of theirs.
    const summary = await payouts.summary(owner, w.orgA);
    expect(summary.cancellationCosts).toEqual([]);
  });

  it('(c2) ETicketsGo at fault on one date of a running event: the organizer keeps every rupee of the rest', async () => {
    if (!guard()) return;
    const w = await newWorld();
    await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 50_000 });
    const { sessionId, bookings } = await futureDateWithSales(w, w.a1, 1);
    // The admin cancel covers whole events; one date with ETicketsGo's decision is the
    // organizer's later date of an event the admin already cancelled with it.
    await db!.event.update({
      where: { id: w.a1 },
      data: {
        status: 'CANCELLED',
        cancellationResponsibility: 'ADMIN_PLATFORM_FAULT',
        cancellationCostBearer: 'PLATFORM',
      },
    });
    await shows.cancelShow(organizerUser as never, sessionId, 'Following the admin cancellation');
    expect(await db!.eventSession.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({
      cancellationResponsibility: 'ADMIN_PLATFORM_FAULT',
      cancellationCostBearer: 'PLATFORM',
    });
    await completeRefunds(w, bookings);
    expect((await costRows(w))[0]).toMatchObject({ status: 'ABSORBED', amountMinor: 236 });
  });

  it('(d) admin, another reason: the bearer is exactly the one chosen, and a choice is required', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const { bookings } = await futureDateWithSales(w, w.aLive, 1);
    await expect(
      events.adminCancelEvent(admin as never, w.aLive, {
        responsibility: 'ADMIN_OTHER',
        reason: 'Venue flooded by the storm',
      }),
    ).rejects.toMatchObject({ status: 400 });
    // Refused before anything changed.
    expect((await db!.event.findUniqueOrThrow({ where: { id: w.aLive } })).status).toBe(
      'PUBLISHED',
    );
    await events.adminCancelEvent(admin as never, w.aLive, {
      responsibility: 'ADMIN_OTHER',
      costBearer: 'PLATFORM',
      reason: 'Venue flooded by the storm',
    });
    await completeRefunds(w, bookings);
    expect((await costRows(w))[0]).toMatchObject({
      status: 'ABSORBED',
      costBearer: 'PLATFORM',
      responsibility: 'ADMIN_OTHER',
      amountMinor: 236,
    });

    const w2 = await newWorld();
    const s2 = await futureDateWithSales(w2, w2.aLive, 1);
    await events.adminCancelEvent(admin as never, w2.aLive, {
      responsibility: 'ADMIN_OTHER',
      costBearer: 'ORGANIZER',
      reason: 'Organizer asked us to cancel for them',
    });
    await completeRefunds(w2, s2.bookings);
    expect((await costRows(w2))[0]).toMatchObject({ status: 'CHARGED', amountMinor: 236 });
    await payouts.generate(owner, w2.orgA);
    expect(await payoutNets(w2)).toEqual([-236]);
  });

  it('admin cancel: no choice refused, a member refused (audited), decided once, never through the status route', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const { sessionId } = await futureDateWithSales(w, w.aLive, 1);
    await expect(
      events.adminCancelEvent(admin as never, w.aLive, { reason: 'no choice made here' } as never),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      events.adminSetStatus(admin as never, w.aLive, 'CANCELLED' as never, 'old door'),
    ).rejects.toMatchObject({ status: 400 });

    const member = await user('member', ['ADMIN']);
    await db!.organizationMember.create({
      data: { organizationId: w.orgA, userId: member.id, role: 'ORGANIZER_OWNER' },
    });
    await expect(
      events.adminCancelEvent(member as never, w.aLive, {
        responsibility: 'ADMIN_PLATFORM_FAULT',
        reason: 'Move my own cost to the platform',
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(
      await db!.auditLog.count({
        where: { actorUserId: member.id, action: 'EVENT_CANCEL_REFUSED' },
      }),
    ).toBe(1);
    expect((await db!.eventSession.findUniqueOrThrow({ where: { id: sessionId } })).status).toBe(
      'SCHEDULED',
    );

    await events.adminCancelEvent(admin as never, w.aLive, {
      responsibility: 'ADMIN_ORGANIZER_FAULT',
      reason: 'Organizer no-show at the venue',
    });
    // The same decision again is a harmless retry; a different one is refused.
    await events.adminCancelEvent(admin as never, w.aLive, {
      responsibility: 'ADMIN_ORGANIZER_FAULT',
      reason: 'Organizer no-show at the venue',
    });
    await expect(
      events.adminCancelEvent(admin as never, w.aLive, {
        responsibility: 'ADMIN_PLATFORM_FAULT',
        reason: 'Changed my mind about it',
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await db!.event.findUniqueOrThrow({ where: { id: w.aLive } })).toMatchObject({
      cancellationResponsibility: 'ADMIN_ORGANIZER_FAULT',
      cancellationCostBearer: 'ORGANIZER',
    });
  });

  it('UNDECIDED: a cancellation with no decision holds the booking; decided once; never twice', async () => {
    if (!guard()) return;
    const w = await newWorld();
    await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 50_000 });
    // Two dates cancelled before decisions were recorded (no responsibility on the session).
    const legacyA = await futureDateWithSales(w, w.a1, 1, true);
    const legacyB = await futureDateWithSales(w, w.a1, 1, true);
    await db!.eventSession.updateMany({
      where: { id: { in: [legacyA.sessionId, legacyB.sessionId] } },
      data: { status: 'CANCELLED' },
    });
    await completeRefunds(w, [...legacyA.bookings, ...legacyB.bookings]);
    // A third, for two admins deciding it at once.
    const legacyC = await futureDateWithSales(w, w.a1, 1, true);
    await db!.eventSession.update({
      where: { id: legacyC.sessionId },
      data: { status: 'CANCELLED' },
    });
    await completeRefunds(w, legacyC.bookings);
    let rows = await costRows(w);
    // The figure is fetched for the deciding admin, but nothing is charged.
    expect(
      rows.map((r: { status: string; costBearer: string | null; amountMinor: number }) => [
        r.status,
        r.costBearer,
        r.amountMinor,
      ]),
    ).toEqual([
      ['UNDECIDED', null, 236],
      ['UNDECIDED', null, 236],
      ['UNDECIDED', null, 236],
    ]);
    const held = await inr(w);
    expect(held.cancellationProcessingPending).toBe(3);
    expect(held.cancellationProcessingUndecided).toBe(3);

    // Held: the two cancelled bookings sit out of the payout, revenue and refund alike.
    await payouts.generate(owner, w.orgA);
    expect(await payoutNets(w)).toEqual([50_000]);
    const allocated = await db!.payoutAllocation.findMany({
      where: { payout: { organizationId: w.orgA } },
      select: { bookingId: true },
    });
    const cancelledBookings = [...legacyA.bookings, ...legacyB.bookings, ...legacyC.bookings];
    expect(allocated.length).toBe(1);
    expect(cancelledBookings).not.toContain(allocated[0].bookingId);
    await db!.payout.updateMany({
      where: { organizationId: w.orgA },
      data: { status: 'PAID', paidAt: new Date() },
    });

    const [a, b, c] = rows;
    // Two admins deciding the same cost at once, differently: exactly one decision lands.
    const raced = await Promise.allSettled([
      costs.decideByHand(c.id, { costBearer: 'PLATFORM', reason: 'racing decision one' }, admin.id),
      costs.decideByHand(
        c.id,
        { costBearer: 'ORGANIZER', reason: 'racing decision two' },
        admin.id,
      ),
    ]);
    expect(raced.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      await db!.auditLog.count({ where: { entityId: c.id, action: 'CANCELLATION_COST_DECIDED' } }),
    ).toBe(1);
    const cBearer = (
      await db!.cancellationProcessingCost.findUniqueOrThrow({ where: { id: c.id } })
    ).costBearer;
    await expect(
      costs.decideByHand(a.id, { costBearer: 'ORGANIZER', reason: 'short' }, admin.id),
    ).rejects.toMatchObject({ status: 400 });
    await costs.decideByHand(
      a.id,
      { costBearer: 'ORGANIZER', reason: 'The organizer asked us to cancel this date' },
      admin.id,
    );
    await costs.decideByHand(
      b.id,
      { costBearer: 'PLATFORM', reason: 'Our ticket scanner outage closed the door' },
      admin.id,
    );
    // Never twice: deciding again - either way - or waiving afterwards is refused.
    for (const attempt of [
      () =>
        costs.decideByHand(
          a.id,
          { costBearer: 'PLATFORM', reason: 'second thoughts here' },
          admin.id,
        ),
      () =>
        costs.decideByHand(
          a.id,
          { costBearer: 'ORGANIZER', reason: 'decide it once more' },
          admin.id,
        ),
      () => costs.waiveByHand(a.id, { reason: 'waive after charging' }, admin.id),
      () =>
        costs.decideByHand(
          b.id,
          { costBearer: 'ORGANIZER', reason: 'second thoughts here' },
          admin.id,
        ),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ status: 409 });
    }
    rows = await costRows(w);
    expect(rows.find((r: { id: string }) => r.id === a.id)).toMatchObject({
      status: 'CHARGED',
      costBearer: 'ORGANIZER',
      amountMinor: 236,
      decidedByUserId: admin.id,
    });
    expect(rows.find((r: { id: string }) => r.id === b.id)).toMatchObject({
      status: 'ABSORBED',
      costBearer: 'PLATFORM',
    });
    expect(
      await db!.auditLog.count({
        where: { entityId: { in: [a.id, b.id] }, action: 'CANCELLATION_COST_DECIDED' },
      }),
    ).toBe(2);

    // Released: A's sale and refund settle with its Rs 2.36; B's settle with nothing extra; C's
    // with whatever the one landed decision said.
    const cCharged = cBearer === 'ORGANIZER' ? 236 : 0;
    await payouts.generate(owner, w.orgA);
    expect(await payoutNets(w)).toEqual([50_000, -236 - cCharged]);
    const after = await inr(w);
    expect(after.cancellationProcessingPending).toBe(0);
    expect(after.cancellationProcessingMinor).toBe(236 + cCharged);
    expect(after.cancellationProcessingAbsorbedMinor).toBe(236 + (236 - cCharged));
  });

  it('an organizer cancelling a date of an event cancelled before decisions existed records none', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const { sessionId } = await futureDateWithSales(w, w.aLive, 1);
    await db!.event.update({ where: { id: w.aLive }, data: { status: 'CANCELLED' } });
    await events.cancelEvent(organizerUser as never, w.aLive, 'Finishing the cancellation');
    expect(await db!.eventSession.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({
      status: 'CANCELLED',
      cancellationResponsibility: null,
      cancellationCostBearer: null,
    });
  });

  it('the database refuses a bearer that contradicts the responsibility or the status', async () => {
    if (!guard()) return;
    const w = await newWorld();
    await expect(
      db!.eventSession.update({
        where: { id: w.sessions[w.aLive] },
        data: {
          cancellationResponsibility: 'ADMIN_PLATFORM_FAULT',
          cancellationCostBearer: 'ORGANIZER',
        },
      }),
    ).rejects.toThrow();
    const { bookings } = await futureDateWithSales(w, w.a1, 1);
    const ref = await db!.refund.create({
      data: {
        bookingId: bookings[0],
        organizationId: w.orgA,
        amountMinor: 10_300,
        sessionCancelled: true,
        status: 'COMPLETED',
        reason: 'resp-itest',
      },
    });
    const pay = await db!.payment.findUniqueOrThrow({ where: { bookingId: bookings[0] } });
    await expect(
      db!.cancellationProcessingCost.create({
        data: {
          paymentId: pay.id,
          bookingId: bookings[0],
          refundId: ref.id,
          organizationId: w.orgA,
          currency: 'INR',
          status: 'CHARGED',
          costBearer: 'PLATFORM',
          amountMinor: 236,
        },
      }),
    ).rejects.toThrow();
  });
});
