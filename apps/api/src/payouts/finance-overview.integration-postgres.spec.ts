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
} from './payout-scoping.fixture';
import { FinanceOverviewService } from './finance-overview.service';

/**
 * integration-real-postgres - the admin finance overview reconciles with what was sold, refunded
 * and paid, scoped to one known world.
 */
describe('integration-real-postgres: finance overview', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let w: World | undefined;

  beforeAll(async () => {
    if (!url) return;
    db = newClient(url);
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      /* skipped */
    }
  });
  afterAll(async () => {
    if (db) {
      if (w) await cleanWorld(db, w).catch(() => undefined);
      await db.$disconnect();
    }
  });

  it('adds exactly what the world sold, refunded and paid, buyer fees kept apart', async () => {
    if (!available) return;
    const svc = new FinanceOverviewService(db as never);
    w = await makeWorld(db!, `fo-${Date.now()}`);
    // Scoped to this world: the overview sums whole tables, and other suites write in parallel.
    const inr = async () =>
      (await svc.overview(new Date(), [w!.orgA, w!.orgB])).currencies.find(
        (c) => c.currency === 'INR',
      ) ?? null;
    const before = await inr();

    const a = await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 24_900 });
    await db!.booking.update({
      where: { id: a.id },
      data: { customerFeeMinor: 498, paymentFeeMinor: 498 },
    });
    await sell(db!, w, w.orgA, w.a1, { subtotalMinor: 69_900, organizerFeeMinor: 1_398 });
    await refund(db!, w.orgA, a.id, 10_000);
    const owner = { id: 'fo-owner', roles: [] } as never;
    const [p] = await payoutsServiceFor(db!).generate(owner, w.orgA);
    await db!.payout.update({ where: { id: p.id }, data: { status: 'PAID', paidAt: new Date() } });

    const after = await inr();
    const d = (k: keyof NonNullable<typeof after>) =>
      (after![k] as number) - ((before?.[k] as number | undefined) ?? 0);

    expect(d('bookings')).toBe(2);
    expect(d('ticketSalesMinor')).toBe(94_800);
    expect(d('buyerFeesMinor')).toBe(498);
    expect(d('organizerFeesMinor')).toBe(1_398);
    expect(d('refundedToBuyersMinor')).toBe(10_000);
    expect(d('organizerRefundShareMinor')).toBe(10_000);
    // Earnings: sales less organizer fees less their refund share. Buyer fees are not in it.
    expect(d('organizerEarningsMinor')).toBe(94_800 - 1_398 - 10_000);
    expect(d('paidMinor')).toBe(p.netMinor);
    expect(p.netMinor).toBe(94_800 - 1_398 - 10_000);
    expect(d('notYetInPayoutMinor')).toBe(0);
  });
});
