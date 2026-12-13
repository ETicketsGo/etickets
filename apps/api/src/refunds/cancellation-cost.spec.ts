import {
  calculateCurrencySettlement,
  organizerCostOf,
  organizerShareOfRefund,
} from '../payouts/currency-settlement.calculator';
import { allocateCurrencySettlement } from '../payouts/payout-allocation';
import { organizerShareOfProviderRefund } from '../payments/settlement/refund-organizer-share';
import {
  onlyCapturedRazorpayPayment,
  razorpayProcessingFee,
  stripeProcessingFee,
} from '../payments/provider/processing-fee';
import { decideCancellationCost } from './cancellation-cost.service';

/**
 * The rule (owner policy 2026-12-12): on an ORGANIZER cancellation the buyer gets everything back,
 * the platform gives up its booking fee, and the organizer bears the provider's ACTUAL processing
 * fee, once per payment. Pure parts here; the database guarantees and the payout ledger are in
 * cancellation-cost.integration-postgres.spec.ts.
 */
describe('organizerShareOfRefund with an organizer processing cost', () => {
  const cancellation = {
    currency: 'INR',
    amountMinor: 10_300, // Rs 100 ticket + Rs 3 fees, all back to the buyer
    taxAddedMinor: 0,
    platformFeeRefundedMinor: 300,
  };

  it('adds the actual fee to the ticket money the organizer gives back', () => {
    expect(organizerShareOfRefund(cancellation)).toBe(10_000);
    expect(organizerShareOfRefund({ ...cancellation, organizerCostMinor: 236 })).toBe(10_236);
  });

  it('hands back the organizer fee in absorb and shared mode: every mode nets minus the cost', () => {
    const saleNet = (organizerFee: number) => 10_000 - organizerFee;
    const customer = {
      currency: 'INR',
      amountMinor: 10_710,
      taxAddedMinor: 0,
      platformFeeRefundedMinor: 710,
    };
    const organizer = {
      currency: 'INR',
      amountMinor: 10_000,
      taxAddedMinor: 0,
      organizerFeeReturnedMinor: 710,
    };
    const shared = {
      currency: 'INR',
      amountMinor: 10_355,
      taxAddedMinor: 0,
      platformFeeRefundedMinor: 355,
      organizerFeeReturnedMinor: 355,
    };
    const cost = { organizerCostMinor: 236 };
    expect(saleNet(0) - organizerShareOfRefund({ ...customer, ...cost })).toBe(-236);
    expect(saleNet(710) - organizerShareOfRefund({ ...organizer, ...cost })).toBe(-236);
    expect(saleNet(355) - organizerShareOfRefund({ ...shared, ...cost })).toBe(-236);
  });

  it('a fee larger than the ticket comes back whole, outside the clamp: exactly minus the cost', () => {
    // Rs 4 ticket, ORGANIZER_PAYS, Rs 5.18 fee, actual cost Rs 2.36.
    const share = organizerShareOfRefund({
      currency: 'INR',
      amountMinor: 400,
      taxAddedMinor: 0,
      organizerFeeReturnedMinor: 518,
      organizerCostMinor: 236,
    });
    expect(share).toBe(400 - 518 + 236);
    expect(400 - 518 - share).toBe(-236);
  });

  it('a buyer refund (no cost) is exactly what it was', () => {
    expect(organizerShareOfRefund({ currency: 'INR', amountMinor: 10_000, taxAddedMinor: 0 })).toBe(
      10_000,
    );
  });

  it('the cost sits outside the clamp, and a negative cost is never a credit', () => {
    expect(
      organizerShareOfRefund({
        currency: 'INR',
        amountMinor: 100,
        taxAddedMinor: 200,
        organizerCostMinor: 236,
      }),
    ).toBe(236);
    expect(organizerShareOfRefund({ ...cancellation, organizerCostMinor: -50 })).toBe(10_000);
  });

  it('only a CHARGED cost counts: PENDING and WAIVED read as zero', () => {
    expect(organizerCostOf({ processingCost: { status: 'CHARGED', amountMinor: 236 } })).toBe(236);
    expect(organizerCostOf({ processingCost: { status: 'PENDING', amountMinor: null } })).toBe(0);
    expect(organizerCostOf({ processingCost: { status: 'WAIVED', amountMinor: 999 } })).toBe(0);
    expect(organizerCostOf({ processingCost: null })).toBe(0);
    expect(organizerCostOf({})).toBe(0);
  });

  it('settlement, allocations and the provider-refund share all take the same figure', () => {
    const refund = { ...cancellation, organizerCostMinor: 236 };
    const [s] = calculateCurrencySettlement({ revenue: [], refunds: [refund] });
    expect(s.refund).toBe(10_236);
    expect(s.net).toBe(-10_236);
    const alloc = allocateCurrencySettlement({
      bookings: [],
      refunds: [{ ...refund, bookingId: 'b1', eventId: 'e1' }],
    });
    expect(alloc.get('INR')![0].refundShareMinor).toBe(10_236);
    expect(
      organizerShareOfProviderRefund(10_300, [refund], {
        amountMinor: 10_300,
        organizerNetMinor: 0,
      }),
    ).toBe(10_236);
  });

  it('Rs 1,00,000 event cancelled (1000 bookings of Rs 100, Razorpay 2% + 18% GST)', () => {
    const per = { ...cancellation, organizerCostMinor: 236 };
    const refunds = Array.from({ length: 1000 }, () => per);
    const [s] = calculateCurrencySettlement({ revenue: [], refunds });
    // Rs 1,00,000 of tickets back, plus Rs 2,360 the organizer bears. Before: the platform did.
    expect(s.refund).toBe(10_000_000 + 236_000);
  });
});

describe('decideCancellationCost', () => {
  const paid = { amountMinor: 10_300, processingFeeMinor: null };

  it('online, buyer bore the fees, fee not recorded yet: PENDING (never an estimate)', () => {
    expect(decideCancellationCost({ paymentMethod: 'ONLINE', payment: paid })).toMatchObject({
      kind: 'PENDING',
    });
  });

  it('the fee recorded on the payment is charged as it is', () => {
    expect(
      decideCancellationCost({
        paymentMethod: 'ONLINE',

        payment: { amountMinor: 10_300, processingFeeMinor: 243 },
      }),
    ).toEqual({ kind: 'CHARGED', amountMinor: 243, source: 'payment_record' });
  });

  it('cash, counter and free bookings: nothing to charge', () => {
    expect(decideCancellationCost({ paymentMethod: 'CASH', payment: null }).kind).toBe('NONE');
    expect(decideCancellationCost({ paymentMethod: 'ONLINE', payment: null }).kind).toBe('NONE');
    expect(
      decideCancellationCost({
        paymentMethod: 'ONLINE',

        payment: { amountMinor: 0, processingFeeMinor: null },
      }).kind,
    ).toBe('NONE');
  });

  it('no fee-mode exception: the actual fee is charged whoever paid the platform fee', () => {
    expect(
      decideCancellationCost({
        paymentMethod: 'ONLINE',
        payment: { amountMinor: 10_000, processingFeeMinor: 236 },
      }),
    ).toEqual({ kind: 'CHARGED', amountMinor: 236, source: 'payment_record' });
  });
});

describe('reading the provider fee', () => {
  it('Razorpay: the fee (GST included) of a captured or refunded payment', () => {
    expect(
      razorpayProcessingFee({
        id: 'pay_1',
        status: 'refunded',
        currency: 'INR',
        fee: 236,
        tax: 36,
      }),
    ).toEqual({
      kind: 'KNOWN',
      feeMinor: 236,
      taxMinor: 36,
      currency: 'INR',
      source: 'razorpay_payment_fee',
    });
  });

  it('Razorpay: no fee before capture, or when the fee is not stated', () => {
    expect(razorpayProcessingFee({ status: 'authorized', fee: 236 }).kind).toBe('NOT_YET');
    expect(razorpayProcessingFee({ status: 'captured', fee: null }).kind).toBe('NOT_YET');
    expect(razorpayProcessingFee({ status: 'captured', fee: -1 }).kind).toBe('NOT_YET');
  });

  it('Razorpay order: exactly one captured payment, or a person decides', () => {
    expect(
      onlyCapturedRazorpayPayment('order_1', [
        { id: 'pay_a', status: 'failed' },
        { id: 'pay_b', status: 'captured', fee: 10 },
      ]),
    ).toMatchObject({ id: 'pay_b' });
    expect(
      onlyCapturedRazorpayPayment('order_1', [
        { id: 'pay_a', status: 'captured' },
        { id: 'pay_b', status: 'captured' },
      ]),
    ).toHaveProperty('reason');
  });

  it('Stripe: the balance transaction fee, with any tax part', () => {
    expect(
      stripeProcessingFee({
        id: 'txn_1',
        currency: 'usd',
        fee: 182,
        fee_details: [
          { amount: 182, type: 'stripe_fee' },
          { amount: 0, type: 'tax' },
        ],
      }),
    ).toEqual({
      kind: 'KNOWN',
      feeMinor: 182,
      taxMinor: 0,
      currency: 'USD',
      source: 'stripe_balance_transaction',
    });
  });

  it('Stripe: no balance transaction yet is NOT_YET', () => {
    expect(stripeProcessingFee(null).kind).toBe('NOT_YET');
    expect(stripeProcessingFee('txn_unexpanded').kind).toBe('NOT_YET');
  });
});
