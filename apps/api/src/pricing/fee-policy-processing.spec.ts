import { FeeMode } from '@eticketsgo/shared-types';
import { calculateFeesWithPolicy, appliedFeePolicy, type FeePolicyRow } from './fee-policy';
import type { FeeTier } from './fee-calculator';

/**
 * Why a booking-fee waiver also lowers payment processing - pinned, so it changes only on purpose.
 *
 * Payment processing is a percentage (2%) of everything the buyer pays: the ticket AND the booking
 * fee. Waiving the booking fee removes it from that base, so processing falls by 2% of the waived
 * fee - ₹0.30 on a ₹15 fee. Processing itself is never waived. The admin preview and checkout both
 * price through `calculateFeesWithPolicy`; a QA run on 2026-11-18 matched the preview to 24 real
 * checkout quotes (INR and USD, every policy kind, 1 and 2 tickets).
 */
const TIERS: FeeTier[] = [{ minMinor: 0, maxMinor: null, feeMinor: 1_500, type: 'FLAT' }];
const waiver: FeePolicyRow = {
  id: 'p',
  scope: 'EVENT',
  eventId: 'e',
  organizationId: 'o',
  kind: 'WAIVE',
  currency: null,
  startsAt: new Date(0),
  endsAt: null,
  maxOrders: null,
  usedOrders: 0,
  status: 'ACTIVE',
  version: 1,
};
const price = (feeMode: FeeMode, policy: FeePolicyRow | null) =>
  calculateFeesWithPolicy({
    subtotalMinor: 50_000,
    feeMode,
    currency: 'INR',
    ticketCount: 1,
    baseTiers: TIERS,
    policy: policy ? { ...policy, applied: appliedFeePolicy(policy) } : null,
  }).fees;

describe('booking-fee waiver and payment processing (₹500 order)', () => {
  it('normal: ₹15 booking fee, processing 2% of ₹515 = ₹10.30, buyer pays ₹525.30', () => {
    const f = price(FeeMode.CUSTOMER_PAYS, null);
    expect([f.bookingFeeMinor, f.paymentFeeMinor, f.customerFeeMinor, f.totalMinor]).toEqual([
      1_500, 1_030, 2_530, 52_530,
    ]);
  });

  it('waived: ₹0 booking fee, processing 2% of ₹500 = ₹10.00, buyer pays ₹510', () => {
    const f = price(FeeMode.CUSTOMER_PAYS, waiver);
    expect([f.bookingFeeMinor, f.paymentFeeMinor, f.customerFeeMinor, f.totalMinor]).toEqual([
      0, 1_000, 1_000, 51_000,
    ]);
  });

  it('organizer-paid: the buyer pays the ticket only; the organizer bears the processing', () => {
    const f = price(FeeMode.ORGANIZER_PAYS, waiver);
    expect([f.customerFeeMinor, f.organizerFeeMinor, f.totalMinor]).toEqual([0, 1_000, 50_000]);
  });

  it('shared: the remaining fees are split, the buyer taking the odd paisa', () => {
    const f = price(FeeMode.SHARED, null);
    expect([f.customerFeeMinor, f.organizerFeeMinor]).toEqual([1_265, 1_265]);
  });
});
