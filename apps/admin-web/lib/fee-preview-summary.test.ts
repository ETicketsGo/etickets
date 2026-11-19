import { describe, expect, it } from 'vitest';
import { previewSummary, type FeePolicyPreview } from './fee-policies';

/** The owner's case: a ₹500 order, ₹15 booking fee, processing 2% of ticket + booking fee. */
const base: FeePolicyPreview = {
  currency: 'INR',
  subtotalMinor: 50_000,
  feeMode: 'CUSTOMER_PAYS',
  schedule: {
    bookingFeeMinor: 1_500,
    paymentFeeMinor: 1_030,
    customerFeeMinor: 2_530,
    organizerFeeMinor: 0,
    totalMinor: 52_530,
  },
  withPolicy: {
    bookingFeeMinor: 0,
    paymentFeeMinor: 1_000,
    customerFeeMinor: 1_000,
    organizerFeeMinor: 0,
    totalMinor: 51_000,
  },
  feeWaivedMinor: 1_500,
  appliesToBasket: true,
  currentPolicy: null,
};

describe('the waiver preview, in words', () => {
  it('says the booking fee is waived and why processing drops by 30 paise', () => {
    const lines = previewSummary(base);
    expect(lines[0]).toMatch(/booking fee of ₹15(\.00)? is waived on a ₹500(\.00)? order/i);
    expect(lines[1]).toMatch(/2% of what the buyer pays \(ticket plus booking fee\)/);
    expect(lines[1]).toMatch(/from ₹10\.30 to ₹10(\.00)?/);
    expect(lines[1]).toMatch(/never waived/);
    expect(lines[2]).toMatch(/buyer pays the remaining fees \(₹10(\.00)?\)/);
  });

  it('names the organizer when the organizer pays', () => {
    const lines = previewSummary({
      ...base,
      feeMode: 'ORGANIZER_PAYS',
      withPolicy: {
        ...base.withPolicy,
        customerFeeMinor: 0,
        organizerFeeMinor: 1_000,
        totalMinor: 50_000,
      },
    });
    expect(lines.at(-1)).toMatch(/organizer pays the remaining fees \(₹10(\.00)?\)/i);
  });

  it('splits the remaining fees when they are shared', () => {
    const lines = previewSummary({
      ...base,
      feeMode: 'SHARED',
      withPolicy: { ...base.withPolicy, customerFeeMinor: 500, organizerFeeMinor: 500 },
    });
    expect(lines.at(-1)).toMatch(/shared: the buyer pays ₹5(\.00)?, the organizer ₹5(\.00)?/);
  });

  it('a reduced fee reads as from-to, in USD too', () => {
    const lines = previewSummary({
      ...base,
      currency: 'USD',
      subtotalMinor: 1_500,
      schedule: { ...base.schedule, bookingFeeMinor: 99, paymentFeeMinor: 32 },
      withPolicy: { ...base.withPolicy, bookingFeeMinor: 49, paymentFeeMinor: 31 },
      feeWaivedMinor: 50,
    });
    expect(lines[0]).toMatch(/goes from \$0\.99 to \$0\.49 \(\$0\.50 less\)/);
    expect(lines[1]).toMatch(/from \$0\.32 to \$0\.31/);
  });

  it('says plainly when the policy would not change the order', () => {
    const lines = previewSummary({
      ...base,
      appliesToBasket: false,
      withPolicy: base.schedule,
      feeWaivedMinor: 0,
    });
    expect(lines[0]).toMatch(/changes nothing/);
    expect(lines[1]).toMatch(/stays ₹10\.30/);
  });
});
