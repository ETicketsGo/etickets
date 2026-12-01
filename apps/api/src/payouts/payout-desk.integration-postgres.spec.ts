import { Role } from '@eticketsgo/shared-types';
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
import { FinanceOverviewService } from './finance-overview.service';
import { PayoutDeskService } from './payout-desk.service';
import { ProviderFundsService } from './provider-funds.service';

/**
 * integration-real-postgres - the admin payout desk. Staff see an organizer who is owed money
 * before any settlement exists, with the money split the way it really is, and prepare ONE
 * consolidated payout themselves; the desk then says the next step is the bank transfer, and a
 * second prepare is refused. Nothing here sends money.
 */
describe('integration-real-postgres: admin payout desk', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let w: World | undefined;
  const admin = { id: 'desk-admin', roles: [Role.SUPER_ADMIN] } as never;

  beforeAll(async () => {
    if (!url) return;
    db = newClient(url);
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      /* skipped */
    }
    if (available) w = await makeWorld(db, `desk-${Date.now()}`);
  });
  afterAll(async () => {
    if (db) {
      if (w) await cleanWorld(db, w).catch(() => undefined);
      await db.$disconnect();
    }
  });

  const deskFor = () => {
    const payouts = payoutsServiceFor(db!);
    const settings = {
      effectiveFor: async () => ({ holdDays: 0, minPayoutMinor: {}, autoGenerate: false }),
    };
    return {
      payouts,
      desk: new PayoutDeskService(
        db as never,
        new FinanceOverviewService(db as never),
        payouts,
        settings as never,
        new ProviderFundsService(db as never, { get: () => undefined } as never),
      ),
    };
  };

  it('shows the organizer before any settlement, prepares one payout, then asks for the transfer', async () => {
    if (!available) return;
    // Stitch-shaped: 3 x Rs 249 with a 2% buyer-paid processing fee, no platform booking fee.
    for (let i = 0; i < 3; i++) {
      const b = await sell(db!, w!, w!.orgA, w!.a1, { subtotalMinor: 24_900 });
      await db!.booking.update({
        where: { id: b.id },
        data: { feeMode: 'CUSTOMER_PAYS', paymentFeeMinor: 498, customerFeeMinor: 498 },
      });
    }
    await db!.organization.update({
      where: { id: w!.orgA },
      data: { legalIdentityStatus: 'APPROVED' } as never,
    });
    const { desk, payouts } = deskFor();

    const before = (await desk.list(admin, [w!.orgA])).rows;
    expect(before).toHaveLength(1);
    const r = before[0];
    expect(r).toMatchObject({
      currency: 'INR',
      bookings: 3,
      ticketSalesMinor: 74_700,
      customerPlatformFeesMinor: 0,
      customerProcessingFeesMinor: 1_494,
      organizerDeductionsMinor: 0,
      netEarningsMinor: 74_700,
      availableMinor: 74_700,
      inPayoutMinor: 0,
      paidMinor: 0,
      outstandingMinor: 74_700,
    });
    expect(r.nextStep).toBe('PREPARE');
    expect(r.readyMinor).toBe(74_700);
    expect(r.availableFunds).toMatchObject({ proven: true, settledCount: 3, paymentCount: 3 });

    const written = await payouts.adminGenerate(admin, w!.orgA);
    expect(written).toHaveLength(1);
    expect(written[0].netMinor).toBe(74_700);
    const alloc = await db!.payoutAllocation.findMany({ where: { payoutId: written[0].id } });
    expect(alloc).toHaveLength(3);

    const after = (await desk.list(admin, [w!.orgA])).rows[0];
    expect(after).toMatchObject({
      availableMinor: 0,
      inPayoutMinor: 74_700,
      outstandingMinor: 74_700,
      nextStep: 'RECORD_TRANSFER',
    });
    expect(after.openPayouts.map((p) => p.id)).toEqual([written[0].id]);

    // Preparing again while that payout waits is refused: never a duplicate.
    await expect(payouts.adminGenerate(admin, w!.orgA)).rejects.toBeTruthy();
    expect(await db!.payout.count({ where: { organizationId: w!.orgA } })).toBe(1);

    // Provider funds cover the prepared-but-unpaid money. Each sale here carries recorded
    // settlement evidence, which is read back as settled without asking any provider.
    const funds = await desk.providerFunds(w!.orgA, 'INR');
    expect(funds.items).toHaveLength(3);
    expect(funds.items.every((i) => i.state === 'SETTLED' && i.detail === 'setl_fixture')).toBe(
      true,
    );
    expect(funds.pendingMinor + funds.unknownMinor).toBe(0);

    const one = await desk.organization(admin, w!.orgA);
    expect(one.rows).toHaveLength(1);
    expect(one.payouts.map((p) => p.id)).toEqual([written[0].id]);

    // Without the provider's settlement on record, the prepared payout waits for funds: the desk
    // says so instead of asking for the transfer.
    const [firstAlloc] = alloc;
    await db!.paymentProviderSettlement.deleteMany({
      where: { payment: { bookingId: firstAlloc.bookingId } },
    });
    const waiting = (await desk.list(admin, [w!.orgA])).rows[0];
    expect(waiting.nextStep).toBe('WAIT_FOR_FUNDS');
    expect(waiting.blockers.map((b) => b.code)).toContain('PROVIDER_FUNDS_PENDING');
    expect(waiting.blockers.find((b) => b.code === 'PROVIDER_FUNDS_PENDING')?.message).toMatch(
      /Waiting for provider funds: .*2 of 3 payments settled/,
    );
  });

  it('says WAIT_FOR_FUNDS, not PREPARE, while the provider has not paid for money past its hold', async () => {
    if (!available) return;
    // Org B: one settled sale and one the provider has not settled - nothing prepared yet.
    await sell(db!, w!, w!.orgB, w!.b1, { subtotalMinor: 24_900 });
    const pending = await sell(db!, w!, w!.orgB, w!.b1, { subtotalMinor: 69_900 });
    await db!.paymentProviderSettlement.deleteMany({
      where: { payment: { bookingId: pending.id } },
    });
    const { desk, payouts } = deskFor();
    const [row] = (await desk.list(admin, [w!.orgB])).rows;
    expect(row).toMatchObject({
      availableMinor: 94_800,
      readyMinor: 0,
      nextStep: 'WAIT_FOR_FUNDS',
      availableFunds: { proven: false, settledCount: 1, paymentCount: 2, waitingMinor: 69_900 },
    });
    expect(row.blockers.map((b) => b.code)).toContain('PROVIDER_FUNDS_PENDING');
    // The organizer's summary agrees: earned and past the hold, but not ready.
    const inr = (await payouts.summaryFor(w!.orgB)).currencies.find((c) => c.currency === 'INR');
    expect(inr).toMatchObject({ net: 94_800, ready: 0, funds: { proven: false } });

    // A provider check is remembered: the page shows it after a reload without asking again.
    await desk.providerFunds(w!.orgB, 'INR', 'desk-admin');
    const [again] = (await desk.list(admin, [w!.orgB])).rows;
    expect(again.lastFundsCheck).toMatchObject({ paymentCount: 2, settledCount: 1 });
    await db!.providerFundsCheck.deleteMany({ where: { organizationId: w!.orgB } });
  });
});
