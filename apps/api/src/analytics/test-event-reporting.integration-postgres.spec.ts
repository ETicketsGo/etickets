import { BusinessReportsService } from './business-reports.service';
import { PayoutsService } from '../payouts/payouts.service';
import {
  Client,
  World,
  cleanWorld,
  loadDatabaseUrl,
  makeWorld,
  newClient,
  payoutsServiceFor,
  refund,
  sell,
} from '../payouts/payout-scoping.fixture';

/**
 * integration-real-postgres - "Leave out test events" on the business reports.
 *
 * An event an admin flagged as a platform test (`testMarkedAt`) and then archived still sold real
 * tickets through a real provider. The performance reports may leave it out when asked; the money
 * owed (payouts) and the money-owed reports always count it. Real SQL, its own world, removed
 * afterwards. Skips, never fabricates a pass, with no DB.
 */
describe('integration-real-postgres: leave out test events', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let reports: BusinessReportsService;
  let payouts: PayoutsService;
  let world: World | undefined;
  const owner = { id: 'test-event-report-itest-owner', roles: [] } as never;
  const from = new Date(Date.now() - 60 * 60 * 1000);
  /*
    The end of the window, fixed once the world is written. Other suites write bookings into the
    same database at the same time; a window that moved between two reads would count theirs in
    one read and not the other.
  */
  let end = new Date();
  const to = () => end;

  const guard = () => {
    if (!available) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] test skipped - DB unavailable');
      return false;
    }
    return true;
  };

  /** Online sales and their payments, confirmed in the range, on every test-marked event. */
  async function testEventSales() {
    const [row] = await db!.$queryRaw<{ gross: bigint; bookings: bigint }[]>`
      SELECT COALESCE(SUM(b."subtotalMinor"), 0)::bigint AS gross,
             COUNT(*)::bigint AS bookings
      FROM "Booking" b
      JOIN "Event" e ON e."id" = b."eventId"
      WHERE e."testMarkedAt" IS NOT NULL AND b."paymentMethod" = 'ONLINE'
        AND b."currency" = 'INR'
        AND b."confirmedAt" >= ${from} AND b."confirmedAt" <= ${to()}
    `;
    return { gross: Number(row.gross), bookings: Number(row.bookings) };
  }

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - no DATABASE_URL');
      return;
    }
    db = newClient(url);
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - DB unavailable');
      return;
    }
    payouts = payoutsServiceFor(db);
    // Growth reuses the all-time retention block; it belongs to no event and is not under test.
    const analytics = { repeatCustomers: async () => ({ totalCustomers: 0, repeatCustomers: 0 }) };
    reports = new BusinessReportsService(db as never, analytics as never, payouts);
    world = await makeWorld(db, `testev-${Date.now()}`);
    const w = world;

    // A real event: Rs 100. The test event: Rs 50, then Rs 20 of it refunded.
    await sell(db, w, w.orgA, w.a1, { subtotalMinor: 10_000 });
    const t = await sell(db, w, w.orgA, w.a2, { subtotalMinor: 5_000 });
    await refund(db, w.orgA, t.id, 2_000);
    await db.booking.update({ where: { id: t.id }, data: { status: 'PARTIALLY_REFUNDED' } });
    // As on PROD: flagged as a test, then archived after it completed.
    await db.event.update({
      where: { id: w.a2 },
      data: { testMarkedAt: new Date(), status: 'ARCHIVED', archivedAt: new Date() },
    });
    end = new Date();
  }, 120_000);

  afterAll(async () => {
    if (db && available && world) await cleanWorld(db, world);
    await db?.$disconnect();
  });

  it('By organizer: unchanged by default, the test event left out when asked', async () => {
    if (!guard()) return;
    const all = await reports.organizerRevenue(from, to());
    const real = await reports.organizerRevenue(from, to(), undefined, {
      excludeTestEvents: true,
    });
    const rowOf = (r: typeof all) =>
      r.organizers.find((o) => o.organizationId === world!.orgA && o.currency === 'INR');

    expect(all.testEventsLeftOut).toBe(false);
    expect(rowOf(all)).toMatchObject({
      grossMinor: 15_000,
      bookings: 2,
      ticketRefundsMinor: 2_000,
    });
    expect(rowOf(all)!.netMinor).toBe(13_000);

    expect(real.testEventsLeftOut).toBe(true);
    expect(rowOf(real)).toMatchObject({ grossMinor: 10_000, bookings: 1, ticketRefundsMinor: 0 });
    expect(rowOf(real)!.netMinor).toBe(10_000);
  });

  it('Day by day and By market: the difference is exactly the test events sales', async () => {
    if (!guard()) return;
    const expected = await testEventSales();
    expect(expected.gross).toBeGreaterThanOrEqual(5_000);

    const inr = (r: Awaited<ReturnType<BusinessReportsService['dailyRevenue']>>) =>
      r.byCurrency.find((c) => c.currency === 'INR')!.totals;
    const dayAll = inr(await reports.dailyRevenue(from, to()));
    const dayReal = inr(await reports.dailyRevenue(from, to(), { excludeTestEvents: true }));
    expect(dayAll.grossMinor - dayReal.grossMinor).toBe(expected.gross);
    expect(dayAll.bookings - dayReal.bookings).toBe(expected.bookings);

    const india = (r: Awaited<ReturnType<BusinessReportsService['marketRevenue']>>) =>
      r.markets.find((m) => m.country === 'India' && m.currency === 'INR')!;
    const marketAll = india(await reports.marketRevenue(from, to()));
    const marketReal = india(await reports.marketRevenue(from, to(), { excludeTestEvents: true }));
    expect(marketAll.grossMinor - marketReal.grossMinor).toBe(expected.gross);
  });

  it('Top experiences, Growth and Payments leave the test event out only when asked', async () => {
    if (!guard()) return;
    const ids = (r: Awaited<ReturnType<BusinessReportsService['topExperiences']>>) =>
      r.experiences.map((e) => e.eventId);
    expect(ids(await reports.topExperiences(from, to(), 100))).toContain(world!.a2);
    const top = await reports.topExperiences(from, to(), 100, { excludeTestEvents: true });
    expect(ids(top)).not.toContain(world!.a2);
    expect(top.testEventsLeftOut).toBe(true);

    const expected = await testEventSales();
    const bookings = (r: Awaited<ReturnType<BusinessReportsService['growth']>>) =>
      r.newBookings.reduce((n, d) => n + d.count, 0);
    const growthAll = await reports.growth(from, to());
    const growthReal = await reports.growth(from, to(), { excludeTestEvents: true });
    expect(bookings(growthAll) - bookings(growthReal)).toBeGreaterThanOrEqual(expected.bookings);

    const paid = (r: Awaited<ReturnType<BusinessReportsService['paymentHealth']>>) =>
      r.outcomes.PAID;
    const healthAll = await reports.paymentHealth(from, to());
    const healthReal = await reports.paymentHealth(from, to(), { excludeTestEvents: true });
    expect(paid(healthAll) - paid(healthReal)).toBeGreaterThanOrEqual(1);
  });

  it('the payout still pays the test event money: finance has no such option', async () => {
    if (!guard()) return;
    await payouts.generate(owner, world!.orgA);
    const rows = await db!.payout.findMany({ where: { organizationId: world!.orgA } });
    expect(rows).toHaveLength(1);
    // Both events: Rs 150 sold, Rs 20 refunded. The archived test event is in it.
    expect(rows[0]).toMatchObject({ grossMinor: 15_000, refundMinor: 2_000, netMinor: 13_000 });
  });
});
