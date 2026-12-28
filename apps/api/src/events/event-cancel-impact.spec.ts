import { showZone } from '../refunds/cash-returns.service';
import { cancelImpact, organizerFeeStillBack, totalsByCurrency } from './event-cancel-impact';

/** A fee the provider stated, recorded on the payment. */
const rec = (amountMinor: number) => ({ amountMinor, kind: 'RECORDED' as const });
const NONE_ESTIMATED = { recorded: 0, lookedUp: 0, estimated: 0, noFee: 0 };

const b = (over: Partial<Parameters<typeof cancelImpact>[1][number]> = {}) => ({
  paymentMethod: 'ONLINE',
  totalMinor: 10_000,
  currency: 'INR',
  cashCollectedAt: null as Date | null,
  refundCount: 0,
  ...over,
});

describe('what cancelling an event does to money', () => {
  it('splits online refunds, cash to give back, free bookings and refunds already open', () => {
    const impact = cancelImpact(2, [
      b(),
      b({ totalMinor: 5_000 }),
      b({ refundCount: 1 }),
      b({ totalMinor: 0 }),
      b({ paymentMethod: 'CASH', cashCollectedAt: new Date(), totalMinor: 21_420 }),
    ]);
    expect(impact).toEqual({
      datesToCancel: 2,
      onlineRefunds: { count: 2, totals: [{ currency: 'INR', amountMinor: 15_000 }] },
      alreadyInRefund: 1,
      free: 1,
      cash: { count: 1, totals: [{ currency: 'INR', amountMinor: 21_420 }] },
      // No fee recorded on these fixtures: three paid online bookings (the partly refunded one
      // included), each estimated at Razorpay's published rate (INR): 236 + 118 + 236 paise.
      processingCost: {
        count: 3,
        totals: [{ currency: 'INR', amountMinor: 590 }],
        estimated: true,
        organizerFeesBack: [],
        partlyRefunded: 1,
        basis: { recorded: 0, lookedUp: 0, estimated: 3, noFee: 0 },
        estimateRates: ['Razorpay 2% + 18% GST'],
      },
    });
  });

  it('never counts cash as an online refund', () => {
    const impact = cancelImpact(1, [b({ paymentMethod: 'CASH', cashCollectedAt: new Date() })]);
    expect(impact.onlineRefunds.count).toBe(0);
    expect(impact.cash.count).toBe(1);
  });

  it('keeps each currency apart', () => {
    expect(
      totalsByCurrency([
        { currency: 'USD', amountMinor: 100 },
        { currency: 'INR', amountMinor: 900 },
        { currency: 'USD', amountMinor: 50 },
      ]),
    ).toEqual([
      { currency: 'INR', amountMinor: 900 },
      { currency: 'USD', amountMinor: 150 },
    ]);
  });
});

describe('the zone a counter list reads a show time in', () => {
  const india = { timezone: null, country: 'India' };
  it("is the space's venue, then its cinema, then the event's venue", () => {
    expect(
      showZone(india, {
        venue: { timezone: 'Asia/Kolkata', country: 'India' },
        cinema: { timezone: 'Europe/London' },
      }),
    ).toBe('Asia/Kolkata');
    expect(showZone(india, { venue: null, cinema: { timezone: 'Asia/Kolkata' } })).toBe(
      'Asia/Kolkata',
    );
  });
  it("falls back to the only zone the event venue's country has", () => {
    expect(showZone(india, null)).toBe('Asia/Kolkata');
  });
  it('says nothing rather than guess for a country with several zones', () => {
    expect(showZone({ timezone: null, country: 'United States' }, null)).toBeNull();
  });
});

describe('what cancelling costs the organizer in payment processing', () => {
  it('counts paid online bookings that get a full refund, per currency', () => {
    const impact = cancelImpact(1, [
      b({ providerCost: rec(236) }),
      b({ providerCost: rec(240) }),
      b({ currency: 'USD', totalMinor: 5_300, providerCost: rec(182) }),
    ]);
    expect(impact.processingCost).toEqual({
      count: 3,
      totals: [
        { currency: 'INR', amountMinor: 476 },
        { currency: 'USD', amountMinor: 182 },
      ],
      estimated: false,
      organizerFeesBack: [],
      partlyRefunded: 0,
      basis: { recorded: 3, lookedUp: 0, estimated: 0, noFee: 0 },
      estimateRates: [],
    });
  });

  it('never uses the buyer payment fee: an unrecorded fee is estimated at the published rate, and says so', () => {
    // The buyer's fee rides along on the row the services read; the type no longer carries it.
    const withBuyerFee = {
      ...b({ provider: 'stripe', currency: 'USD', totalMinor: 1_000 }),
      paymentFeeMinor: 22,
    };
    const impact = cancelImpact(1, [withBuyerFee]);
    // Stripe US standard: 2.9% of $10 + 30c = 59c. Not the 22c the buyer was charged.
    expect(impact.processingCost).toEqual({
      count: 1,
      totals: [{ currency: 'USD', amountMinor: 59 }],
      estimated: true,
      organizerFeesBack: [],
      partlyRefunded: 0,
      basis: { recorded: 0, lookedUp: 0, estimated: 1, noFee: 0 },
      estimateRates: ['Stripe 2.9% + 30c'],
    });
  });

  it('counts each kind: recorded, looked up, estimated, and the test gateway that charges nothing', () => {
    const impact = cancelImpact(1, [
      b({ providerCost: rec(236) }),
      b({ providerCost: { amountMinor: 240, kind: 'LOOKED_UP' } }),
      b({ providerCost: { amountMinor: 236, kind: 'ESTIMATED', rate: 'razorpay' } }),
      b({ providerCost: { amountMinor: 0, kind: 'NO_FEE' } }),
    ]);
    expect(impact.processingCost).toMatchObject({
      count: 4,
      totals: [{ currency: 'INR', amountMinor: 712 }],
      estimated: true,
      basis: { recorded: 1, lookedUp: 1, estimated: 1, noFee: 1 },
      estimateRates: ['Razorpay 2% + 18% GST'],
    });
  });

  it('is not an estimate when every fee is actual (recorded or looked up)', () => {
    const impact = cancelImpact(1, [
      b({ providerCost: rec(236) }),
      b({ providerCost: { amountMinor: 240, kind: 'LOOKED_UP' } }),
    ]);
    expect(impact.processingCost.estimated).toBe(false);
    expect(impact.processingCost.estimateRates).toEqual([]);
  });

  it('leaves out cash and free bookings', () => {
    const impact = cancelImpact(1, [
      b({ paymentMethod: 'CASH', cashCollectedAt: new Date(), providerCost: rec(1) }),
      b({ totalMinor: 0 }),
    ]);
    expect(impact.processingCost).toEqual({
      count: 0,
      totals: [],
      estimated: false,
      organizerFeesBack: [],
      partlyRefunded: 0,
      basis: NONE_ESTIMATED,
      estimateRates: [],
    });
  });

  it('charges fee-absorbing bookings too, and says their own fee comes back', () => {
    const impact = cancelImpact(1, [
      b({ organizerFeeMinor: 710, providerCost: rec(236) }),
      b({ organizerFeeMinor: 355, providerCost: rec(236) }),
    ]);
    expect(impact.processingCost).toEqual({
      count: 2,
      totals: [{ currency: 'INR', amountMinor: 472 }],
      estimated: false,
      organizerFeesBack: [{ currency: 'INR', amountMinor: 1065 }],
      partlyRefunded: 0,
      basis: { recorded: 2, lookedUp: 0, estimated: 0, noFee: 0 },
      estimateRates: [],
    });
  });

  it('a partly refunded booking: only the pro-rata fee still to come back, as RefundsService returns it', () => {
    // Three Rs 1,000 tickets, Rs 105 organizer fee. The buyer handed one back (fee kept).
    const partly = b({
      refundCount: 1,
      organizerFeeMinor: 10_500,
      ticketsMinor: 300_000,
      buyerRefundedTicketsMinor: 100_000,
      providerCost: rec(236),
    });
    expect(organizerFeeStillBack(partly)).toBe(7_000);
    // An earlier cancellation pass already returned a third: only the next third is left.
    expect(organizerFeeStillBack({ ...partly, organizerFeeReturnedMinor: 3_500 })).toBe(3_500);
    // Everything already back: nothing more, never negative.
    expect(organizerFeeStillBack({ ...partly, organizerFeeReturnedMinor: 7_000 })).toBe(0);
    expect(cancelImpact(1, [partly]).processingCost.organizerFeesBack).toEqual([
      { currency: 'INR', amountMinor: 7_000 },
    ]);
  });

  it('counts a partly refunded booking and calls the figures an estimate', () => {
    const impact = cancelImpact(1, [b({ refundCount: 1, providerCost: rec(236) })]);
    expect(impact.processingCost).toMatchObject({
      count: 1,
      totals: [{ currency: 'INR', amountMinor: 236 }],
      estimated: true,
      partlyRefunded: 1,
    });
  });
});
