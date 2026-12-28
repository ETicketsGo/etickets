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
import { CancellationRefundsService } from './cancellation-refunds.service';
import { RefundsService } from './refunds.service';
import { OrgAccessService } from '../tenancy/org-access.service';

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
  /** An admin holding EVENT_REVIEW only: may cancel for the organizer's fault, not on ETicketsGo. */
  let reviewer: { id: string; roles: string[] };
  let organizerUser: { id: string; roles: string[] };
  /** The same EventsService, with the real refund opening behind it (`openFor`). */
  let eventsWithRefunds: EventsService;
  let refundsService: RefundsService;
  let cancellationRefunds: CancellationRefundsService;
  const told: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const alerts: Array<{ kind: string; facts: Record<string, unknown> }> = [];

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
    const access = new OrgAccessService(db as never, audit);
    // Membership is not what these cases test; capabilities are, so they are the real check.
    const allowAll = {
      assertMember: async () => undefined,
      isPlatformAdmin: (u: never) => access.isPlatformAdmin(u),
      assertPlatformCapability: (u: never, p: never) => access.assertPlatformCapability(u, p),
    } as never;
    const cfg = { get: () => 15 } as never;
    const audience = {
      notifyOrganizationOwners: async (
        _org: string,
        type: string,
        payload: Record<string, unknown>,
      ) => {
        told.push({ type, payload });
        return 1;
      },
    } as never;
    shows = new ShowsService(db as never, allowAll, audit, cfg);
    events = new EventsService(db as never, allowAll, audit, audience, cfg, shows, {} as never);
    const noop = new Proxy({}, { get: () => async () => undefined }) as never;
    refundsService = new RefundsService(db as never, noop, noop, access, audit, noop, noop, noop);
    cancellationRefunds = new CancellationRefundsService(
      db as never,
      refundsService,
      { cancelForCancelledSession: async () => 0, reverseUnreversed: async () => 0 } as never,
      undefined,
      {
        notify: async (a: { kind: string; facts: Record<string, unknown> }) => {
          alerts.push(a);
          return {} as never;
        },
      } as never,
    );
    eventsWithRefunds = new EventsService(
      db as never,
      allowAll,
      audit,
      audience,
      cfg,
      shows,
      {} as never,
      cancellationRefunds,
    );
    payouts = payoutsServiceFor(db);
    costs = new CancellationCostService(db as never, payments as never, audit);
    overview = new FinanceOverviewService(db as never);
    admin = await user('admin', ['ADMIN']);
    // Putting the fee on ETicketsGo is a finance decision (FINANCE_RESOLVE); this admin holds it.
    await db.adminGrant.create({ data: { userId: admin.id, permission: 'FINANCE_RESOLVE' } });
    reviewer = await user('reviewer', ['ADMIN']);
    organizerUser = await user('owner', []);
  }, 60_000);

  afterAll(async () => {
    if (!db || !available) return;
    for (const w of worlds) await cleanWorld(db, w);
    await db.auditLog.deleteMany({ where: { actorUserId: { in: userIds } } });
    await db.adminGrant.deleteMany({ where: { userId: { in: userIds } } });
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
  /**
   * An event the OLD admin route cancelled: CANCELLED, no decision, none of its dates cancelled,
   * its buyers never refunded; the worker has since marked the ended date COMPLETED.
   */
  async function oldWayCancelled(w: World) {
    const past = await ticketed(w, await futureDateWithSales(w, w.aLive, 1, true));
    await db!.eventSession.update({ where: { id: past.sessionId }, data: { status: 'COMPLETED' } });
    const future = await ticketed(w, await futureDateWithSales(w, w.aLive, 1));
    await db!.event.update({ where: { id: w.aLive }, data: { status: 'CANCELLED' } });
    return { past, future };
  }

  /** One valid ticket per booking, as checkout issues it: a refund is of the tickets bought. */
  async function ticketed<T extends { sessionId: string; bookings: string[] }>(w: World, d: T) {
    const type = await db!.ticketType.create({
      data: { eventSessionId: d.sessionId, name: 'General', priceMinor: 10_000, quantityTotal: 50 },
    });
    for (const bookingId of d.bookings) {
      seq += 1;
      await db!.ticket.create({
        data: {
          bookingId,
          ticketTypeId: type.id,
          eventSessionId: d.sessionId,
          organizationId: w.orgA,
          serial: `resp-${stamp}-${seq}`,
          nonce: `n-${seq}`,
        },
      });
    }
    return d;
  }

  /** My dates only: the fixture's own empty date on the event is not what is asserted here. */
  const mine = async (eventId: string, ids: string[]) =>
    (await eventsWithRefunds.remainingDates(eventId)).dates.filter((d) =>
      ids.includes(d.sessionId),
    );
  const refundsOf = (bookingIds: string[]) =>
    db!.refund.findMany({
      where: { bookingId: { in: bookingIds } },
      select: { bookingId: true, status: true, amountMinor: true, sessionCancelled: true },
    });

  it('old-way cancelled event: past and future dates both listed, both cancelled and refunded 100%; a repeat changes nothing', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const { past, future } = await oldWayCancelled(w);

    const listed = await mine(w.aLive, [past.sessionId, future.sessionId]);
    expect(listed.map((d) => [d.sessionId, d.past, d.paidBookings, d.refunds])).toEqual([
      [past.sessionId, true, 1, 0],
      [future.sessionId, false, 1, 0],
    ]);
    expect(listed[0].paidTotals).toEqual([{ currency: 'INR', amountMinor: 10_300 }]);

    told.length = 0;
    await eventsWithRefunds.resolveRemainingDate(admin as never, w.aLive, past.sessionId, {
      outcome: 'NOT_HELD',
      responsibility: 'ADMIN_ORGANIZER_FAULT',
      reason: 'The organizer never opened the doors',
    });
    await eventsWithRefunds.resolveRemainingDate(admin as never, w.aLive, future.sessionId, {
      outcome: 'NOT_HELD',
      responsibility: 'ADMIN_OTHER',
      costBearer: 'ORGANIZER',
      reason: 'The venue closed for repairs',
    });
    const sessions = await db!.eventSession.findMany({
      where: { id: { in: [past.sessionId, future.sessionId] } },
      orderBy: { startsAt: 'asc' },
    });
    expect(
      sessions.map((x: { status: string; cancellationResponsibility: string | null }) => [
        x.status,
        x.cancellationResponsibility,
      ]),
    ).toEqual([
      ['CANCELLED', 'ADMIN_ORGANIZER_FAULT'],
      ['CANCELLED', 'ADMIN_OTHER'],
    ]);
    // 100% back: Rs 100 ticket + Rs 3 fees, as a cancellation refund, for each buyer.
    const opened = await refundsOf([...past.bookings, ...future.bookings]);
    expect(opened).toHaveLength(2);
    for (const r of opened)
      expect(r).toMatchObject({ status: 'REQUESTED', amountMinor: 10_300, sessionCancelled: true });
    expect(await mine(w.aLive, [past.sessionId, future.sessionId])).toEqual([]);
    expect(told.map((t) => [t.type, t.payload.costBearer])).toEqual([
      ['EVENT_CANCELLED_BY_ADMIN', 'ORGANIZER'],
      ['EVENT_CANCELLED_BY_ADMIN', 'ORGANIZER'],
    ]);

    // The same answer again is a no-op; the other answer is refused.
    const again = await eventsWithRefunds.resolveRemainingDate(
      admin as never,
      w.aLive,
      past.sessionId,
      {
        outcome: 'NOT_HELD',
        responsibility: 'ADMIN_ORGANIZER_FAULT',
        reason: 'The organizer never opened the doors',
      },
    );
    expect(again).toMatchObject({ changed: false, outcome: 'NOT_HELD' });
    await expect(
      eventsWithRefunds.resolveRemainingDate(admin as never, w.aLive, past.sessionId, {
        outcome: 'TOOK_PLACE',
        reason: 'Actually it went ahead',
      }),
    ).rejects.toMatchObject({ status: 409 });
    // Not held again, but with another fault or another bearer: refused, never silently dropped.
    await expect(
      eventsWithRefunds.resolveRemainingDate(admin as never, w.aLive, past.sessionId, {
        outcome: 'NOT_HELD',
        responsibility: 'ADMIN_PLATFORM_FAULT',
        reason: 'It was our outage after all',
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      eventsWithRefunds.resolveRemainingDate(admin as never, w.aLive, future.sessionId, {
        outcome: 'NOT_HELD',
        responsibility: 'ADMIN_OTHER',
        costBearer: 'PLATFORM',
        reason: 'The venue closed for repairs',
      }),
    ).rejects.toMatchObject({ status: 409 });
    const kept = await db!.eventSession.findMany({
      where: { id: { in: [past.sessionId, future.sessionId] } },
      orderBy: { startsAt: 'asc' },
      select: { cancellationResponsibility: true, cancellationCostBearer: true },
    });
    expect(kept).toEqual([
      { cancellationResponsibility: 'ADMIN_ORGANIZER_FAULT', cancellationCostBearer: 'ORGANIZER' },
      { cancellationResponsibility: 'ADMIN_OTHER', cancellationCostBearer: 'ORGANIZER' },
    ]);
    expect(await refundsOf([...past.bookings, ...future.bookings])).toHaveLength(2);
    expect(told).toHaveLength(2);
    expect(
      await db!.auditLog.count({
        where: {
          entityId: { in: [past.sessionId, future.sessionId] },
          action: 'EVENT_DATE_RESOLVED',
        },
      }),
    ).toBe(2);
  });

  it('old-way cancelled event: "it took place" keeps the date and its bookings; never decided for a date to come', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const { past, future } = await oldWayCancelled(w);
    await expect(
      eventsWithRefunds.resolveRemainingDate(admin as never, w.aLive, future.sessionId, {
        outcome: 'TOOK_PLACE',
        reason: 'It is not even on yet',
      }),
    ).rejects.toMatchObject({ status: 409 });
    const kept = await eventsWithRefunds.resolveRemainingDate(
      admin as never,
      w.aLive,
      past.sessionId,
      { outcome: 'TOOK_PLACE', reason: 'Gate scans show the audience came' },
    );
    expect(kept).toMatchObject({ outcome: 'TOOK_PLACE', changed: true });
    const session = await db!.eventSession.findUniqueOrThrow({ where: { id: past.sessionId } });
    expect(session.status).toBe('COMPLETED');
    expect(session.tookPlaceConfirmedByUserId).toBe(admin.id);
    expect(session.tookPlaceReason).toBe('Gate scans show the audience came');
    const booking = await db!.booking.findUniqueOrThrow({ where: { id: past.bookings[0] } });
    expect(booking.status).toBe('CONFIRMED');
    expect(await refundsOf(past.bookings)).toEqual([]);
    expect(
      (await mine(w.aLive, [past.sessionId, future.sessionId])).map((d) => d.sessionId),
    ).toEqual([future.sessionId]);
    // Idempotent, and not reversible into a cancellation here.
    expect(
      await eventsWithRefunds.resolveRemainingDate(admin as never, w.aLive, past.sessionId, {
        outcome: 'TOOK_PLACE',
        reason: 'Gate scans show the audience came',
      }),
    ).toMatchObject({ changed: false });
    await expect(
      eventsWithRefunds.resolveRemainingDate(admin as never, w.aLive, past.sessionId, {
        outcome: 'NOT_HELD',
        responsibility: 'ADMIN_ORGANIZER_FAULT',
        reason: 'Second thoughts on this date',
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await refundsOf(past.bookings)).toEqual([]);
  });

  it('ETicketsGo bearing the fee needs FINANCE_RESOLVE; the organizer-fault choice does not; the organizer is told once', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const { sessionId } = await futureDateWithSales(w, w.aLive, 1);
    await expect(
      events.adminCancelEvent(reviewer as never, w.aLive, {
        responsibility: 'ADMIN_PLATFORM_FAULT',
        reason: 'Our outage, so we pay',
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      events.adminCancelEvent(reviewer as never, w.aLive, {
        responsibility: 'ADMIN_OTHER',
        costBearer: 'PLATFORM',
        reason: 'Nobody at fault, we pay',
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(await db!.event.findUniqueOrThrow({ where: { id: w.aLive } })).toMatchObject({
      status: 'PUBLISHED',
      cancellationResponsibility: null,
    });
    expect((await db!.eventSession.findUniqueOrThrow({ where: { id: sessionId } })).status).toBe(
      'SCHEDULED',
    );

    told.length = 0;
    await events.adminCancelEvent(reviewer as never, w.aLive, {
      responsibility: 'ADMIN_ORGANIZER_FAULT',
      reason: 'The organizer lost the venue',
    });
    expect(await db!.event.findUniqueOrThrow({ where: { id: w.aLive } })).toMatchObject({
      status: 'CANCELLED',
      cancellationCostBearer: 'ORGANIZER',
    });
    await events.adminCancelEvent(reviewer as never, w.aLive, {
      responsibility: 'ADMIN_ORGANIZER_FAULT',
      reason: 'The organizer lost the venue',
    });
    expect(told).toEqual([
      {
        type: 'EVENT_CANCELLED_BY_ADMIN',
        payload: expect.objectContaining({
          eventId: w.aLive,
          responsibility: 'ADMIN_ORGANIZER_FAULT',
          costBearer: 'ORGANIZER',
          reason: 'The organizer lost the venue',
        }),
      },
    ]);

    // The same rule on a remaining date of an old-way cancelled event.
    const w2 = await newWorld();
    const { past } = await oldWayCancelled(w2);
    await expect(
      eventsWithRefunds.resolveRemainingDate(reviewer as never, w2.aLive, past.sessionId, {
        outcome: 'NOT_HELD',
        responsibility: 'ADMIN_PLATFORM_FAULT',
        reason: 'Our outage, so we pay',
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(await refundsOf(past.bookings)).toEqual([]);
    await eventsWithRefunds.resolveRemainingDate(admin as never, w2.aLive, past.sessionId, {
      outcome: 'NOT_HELD',
      responsibility: 'ADMIN_PLATFORM_FAULT',
      reason: 'Our outage, so we pay',
    });
    expect(
      (await db!.eventSession.findUniqueOrThrow({ where: { id: past.sessionId } }))
        .cancellationCostBearer,
    ).toBe('PLATFORM');
    expect(await refundsOf(past.bookings)).toHaveLength(1);
  });

  it('a cancellation refund does not depend on the organizer: they cannot reject it, and one unpaid 48 h alerts the admins', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const { sessionId, bookings } = await ticketed(w, await futureDateWithSales(w, w.aLive, 2));
    await eventsWithRefunds.cancelEvent(organizerUser as never, w.aLive, 'The artist is unwell');
    const [r1, r2] = await db!.refund.findMany({
      where: { bookingId: { in: bookings } },
      orderBy: { createdAt: 'asc' },
    });
    expect(r1).toMatchObject({ status: 'REQUESTED', sessionCancelled: true, amountMinor: 10_300 });
    await db!.organizationMember.create({
      data: { organizationId: w.orgA, userId: organizerUser.id, role: 'ORGANIZER_OWNER' },
    });
    await expect(
      refundsService.process(organizerUser as never, r1.id, 'REJECT'),
    ).rejects.toMatchObject({ status: 409 });
    expect((await db!.refund.findUniqueOrThrow({ where: { id: r1.id } })).status).toBe('REQUESTED');
    expect(sessionId).toBeTruthy();

    // 48 h: counted at 49 h after it was opened, not at 47 h (others in the database cancel out).
    const opened = new Date('2090-01-01T00:00:00Z');
    await db!.refund.update({ where: { id: r2.id }, data: { createdAt: opened } });
    alerts.length = 0;
    const at47 = await cancellationRefunds.alertStale(new Date(opened.getTime() + 47 * 3_600_000));
    const at49 = await cancellationRefunds.alertStale(new Date(opened.getTime() + 49 * 3_600_000));
    expect(at49 - at47).toBe(1);
    const last = alerts[alerts.length - 1];
    expect(last.kind).toBe('CANCELLATION_REFUND_STALE');
    expect(last.facts.count).toBe(at49);
  });
  /**
   * One paid booking of `n` tickets at Rs 100 (+ Rs 3 fees each) on a new date of the live event,
   * with its tickets issued and its payment settled for the full amount.
   */
  async function bookingOf(w: World, n: number) {
    const d = await futureDateWithSales(w, w.aLive, 1);
    const bookingId = d.bookings[0];
    const total = n * 10_300;
    await db!.booking.update({
      where: { id: bookingId },
      data: { subtotalMinor: n * 10_000, bookingFeeMinor: n * 300, totalMinor: total },
    });
    await db!.payment.updateMany({ where: { bookingId }, data: { amountMinor: total } });
    const type = await db!.ticketType.create({
      data: { eventSessionId: d.sessionId, name: 'General', priceMinor: 10_000, quantityTotal: 50 },
    });
    const tickets: string[] = [];
    for (let i = 0; i < n; i += 1) {
      seq += 1;
      const t = await db!.ticket.create({
        data: {
          bookingId,
          ticketTypeId: type.id,
          eventSessionId: d.sessionId,
          organizationId: w.orgA,
          serial: `resp-${stamp}-${seq}`,
          nonce: `n-${seq}`,
        },
      });
      tickets.push(t.id);
    }
    return { sessionId: d.sessionId, bookingId, tickets, total };
  }
  const refundRows = (bookingId: string) =>
    db!.refund.findMany({
      where: { bookingId },
      orderBy: { createdAt: 'asc' },
      select: {
        status: true,
        amountMinor: true,
        sessionCancelled: true,
        ticketIds: true,
      },
    });

  it('partly refunded, then the show is cancelled: the rest comes back once, and a re-run sweep adds nothing', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const b = await bookingOf(w, 3);
    // The buyer returned 1 of 3 tickets earlier: Rs 100 back, as their own refund.
    await db!.refund.create({
      data: {
        bookingId: b.bookingId,
        organizationId: w.orgA,
        amountMinor: 10_000,
        status: 'COMPLETED',
        reason: 'buyer changed their mind',
        ticketIds: [b.tickets[0]],
      },
    });
    await db!.ticket.update({ where: { id: b.tickets[0] }, data: { status: 'REFUNDED' } });
    await db!.booking.update({
      where: { id: b.bookingId },
      data: { status: 'PARTIALLY_REFUNDED' },
    });

    await eventsWithRefunds.cancelEvent(organizerUser as never, w.aLive, 'The artist is unwell');
    await cancellationRefunds.sweep();
    await cancellationRefunds.sweep();
    expect(await refundRows(b.bookingId)).toEqual([
      expect.objectContaining({
        status: 'COMPLETED',
        amountMinor: 10_000,
        sessionCancelled: false,
      }),
      {
        status: 'REQUESTED',
        // Rs 309 paid, Rs 100 already back: Rs 209, the two remaining tickets and all fees.
        amountMinor: 20_900,
        sessionCancelled: true,
        ticketIds: expect.arrayContaining([b.tickets[1], b.tickets[2]]),
      },
    ]);
  });

  it('a buyer request the organizer rejected, then the show is cancelled: the full amount comes back', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const b = await bookingOf(w, 1);
    await db!.refund.create({
      data: {
        bookingId: b.bookingId,
        organizationId: w.orgA,
        amountMinor: 10_000,
        status: 'REJECTED',
        reason: 'buyer asked, organizer said no',
        ticketIds: [b.tickets[0]],
      },
    });
    await eventsWithRefunds.cancelEvent(organizerUser as never, w.aLive, 'The venue flooded');
    await cancellationRefunds.sweep();
    expect(await refundRows(b.bookingId)).toEqual([
      expect.objectContaining({ status: 'REJECTED', sessionCancelled: false }),
      expect.objectContaining({ status: 'REQUESTED', amountMinor: 10_300, sessionCancelled: true }),
    ]);
  });

  it("a buyer's refund in flight when the show is cancelled: no second refund races it; the rest follows once it settles, and a stale one alerts", async () => {
    if (!guard()) return;
    const w = await newWorld();
    const b = await bookingOf(w, 2);
    const own = await db!.refund.create({
      data: {
        bookingId: b.bookingId,
        organizationId: w.orgA,
        amountMinor: 10_000,
        status: 'REQUESTED',
        reason: 'buyer asked',
        ticketIds: [b.tickets[0]],
      },
    });
    await eventsWithRefunds.cancelEvent(organizerUser as never, w.aLive, 'The venue flooded');
    await cancellationRefunds.sweep();
    expect(await refundRows(b.bookingId)).toHaveLength(1);

    // Stuck for two days on a cancelled show: counted at 49 h, not at 47 h.
    const opened = new Date('2091-01-01T00:00:00Z');
    await db!.refund.update({ where: { id: own.id }, data: { createdAt: opened } });
    const at47 = await cancellationRefunds.alertStale(new Date(opened.getTime() + 47 * 3_600_000));
    const at49 = await cancellationRefunds.alertStale(new Date(opened.getTime() + 49 * 3_600_000));
    expect(at49 - at47).toBe(1);

    // The organizer says no to the buyer's own request: the cancellation refund opens, in full.
    await db!.refund.update({ where: { id: own.id }, data: { status: 'REJECTED' } });
    await cancellationRefunds.sweep();
    await cancellationRefunds.sweep();
    const rows = await refundRows(b.bookingId);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'REJECTED', sessionCancelled: false }),
        expect.objectContaining({
          status: 'REQUESTED',
          amountMinor: 20_600,
          sessionCancelled: true,
        }),
      ]),
    );
  });

  it('a show that never opened a refund alerts two days after it was cancelled', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const b = await bookingOf(w, 1);
    const cancelledAt = new Date('2092-01-01T00:00:00Z');
    // Cancelled by a path that opened nothing (the sweep has not reached it yet).
    await db!.eventSession.update({
      where: { id: b.sessionId },
      data: { status: 'CANCELLED', cancelledAt },
    });
    const at47 = await cancellationRefunds.alertStale(
      new Date(cancelledAt.getTime() + 47 * 3_600_000),
    );
    const at49 = await cancellationRefunds.alertStale(
      new Date(cancelledAt.getTime() + 49 * 3_600_000),
    );
    expect(at49 - at47).toBe(1);
  });

  it('two admins answering one date at once, opposite ways: exactly one answer is written', async () => {
    if (!guard()) return;
    for (let round = 0; round < 3; round += 1) {
      const w = await newWorld();
      const { past } = await oldWayCancelled(w);
      const results = await Promise.allSettled([
        eventsWithRefunds.resolveRemainingDate(admin as never, w.aLive, past.sessionId, {
          outcome: 'NOT_HELD',
          responsibility: 'ADMIN_ORGANIZER_FAULT',
          reason: 'The organizer never opened the doors',
        }),
        eventsWithRefunds.resolveRemainingDate(admin as never, w.aLive, past.sessionId, {
          outcome: 'TOOK_PLACE',
          reason: 'Gate scans show the audience came',
        }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const session = await db!.eventSession.findUniqueOrThrow({ where: { id: past.sessionId } });
      const cancelled = session.status === 'CANCELLED';
      expect(cancelled).toBe(session.tookPlaceConfirmedAt === null);
      expect(await refundsOf(past.bookings)).toHaveLength(cancelled ? 1 : 0);
    }

    // Deterministically: once a date is confirmed as held, the cancel write itself refuses.
    const w = await newWorld();
    const { past } = await oldWayCancelled(w);
    await eventsWithRefunds.resolveRemainingDate(admin as never, w.aLive, past.sessionId, {
      outcome: 'TOOK_PLACE',
      reason: 'Gate scans show the audience came',
    });
    await expect(
      shows.cancelShowAsPlatform(
        admin as never,
        past.sessionId,
        'late second answer',
        {
          responsibility: 'ADMIN_ORGANIZER_FAULT',
          costBearer: 'ORGANIZER',
          reason: 'late second answer',
          actorUserId: admin.id,
        },
        { reopenFinished: true },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      (await db!.eventSession.findUniqueOrThrow({ where: { id: past.sessionId } })).status,
    ).toBe('COMPLETED');
  });

  it('a date confirmed as held between the cancel read and its write: the write refuses and nothing is kept', async () => {
    if (!guard()) return;
    const w = await newWorld();
    const { past } = await oldWayCancelled(w);
    const before = await db!.eventSession.findUniqueOrThrow({ where: { id: past.sessionId } });
    expect(before.status).not.toBe('CANCELLED');
    expect(before.tookPlaceConfirmedAt).toBeNull();

    // The other admin's "it took place" lands after every check the cancel makes up front,
    // just before its write: only the conditional write itself can refuse it.
    const client = db as unknown as { $transaction: (...args: unknown[]) => Promise<unknown> };
    const realTransaction = client.$transaction.bind(client);
    const spy = jest.spyOn(client, '$transaction').mockImplementationOnce(async (...args) => {
      await db!.eventSession.update({
        where: { id: past.sessionId },
        data: { tookPlaceConfirmedAt: new Date() },
      });
      return realTransaction(...args);
    });
    try {
      await expect(
        shows.cancelShowAsPlatform(
          admin as never,
          past.sessionId,
          'crossed answer',
          {
            responsibility: 'ADMIN_ORGANIZER_FAULT',
            costBearer: 'ORGANIZER',
            reason: 'crossed answer',
            actorUserId: admin.id,
          },
          { reopenFinished: true },
        ),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      spy.mockRestore();
    }
    const after = await db!.eventSession.findUniqueOrThrow({ where: { id: past.sessionId } });
    expect(after.status).toBe(before.status);
    expect(after.tookPlaceConfirmedAt).not.toBeNull();
    expect(await refundsOf(past.bookings)).toHaveLength(0);
  });
});
