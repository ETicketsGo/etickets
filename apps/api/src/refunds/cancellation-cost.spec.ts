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
import { holdsBooking, statusFor } from './cancellation-cost-rules';
import {
  adminCancelEventSchema,
  adminDecision,
  costBearerFor,
  organizerDecision,
} from './cancellation-responsibility';
import { cancelShowSchema } from '@eticketsgo/validation';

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

  it('only a CHARGED cost counts: PENDING, UNDECIDED and ABSORBED read as zero', () => {
    expect(organizerCostOf({ processingCost: { status: 'CHARGED', amountMinor: 236 } })).toBe(236);
    expect(organizerCostOf({ processingCost: { status: 'PENDING', amountMinor: null } })).toBe(0);
    expect(organizerCostOf({ processingCost: { status: 'UNDECIDED', amountMinor: 236 } })).toBe(0);
    expect(organizerCostOf({ processingCost: { status: 'ABSORBED', amountMinor: 236 } })).toBe(0);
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

describe('decideCancellationCost: the bearer the cancellation recorded', () => {
  const unknown = { amountMinor: 10_300, processingFeeMinor: null };
  const known = { amountMinor: 10_300, processingFeeMinor: 243 };
  const facts = (
    payment: {
      amountMinor: number;
      processingFeeMinor: number | null;
      processingFeeTaxMinor?: number | null;
    },
    costBearer: 'ORGANIZER' | 'PLATFORM' | null,
  ) => ({
    paymentMethod: 'ONLINE',
    payment,
    costBearer,
  });

  it('organizer bears it, fee known: CHARGED at the recorded figure', () => {
    expect(decideCancellationCost(facts(known, 'ORGANIZER'))).toMatchObject({
      kind: 'RECORD',
      status: 'CHARGED',
      costBearer: 'ORGANIZER',
      amountMinor: 243,
      source: 'payment_record',
    });
  });

  it('carries the tax recorded with the fee, and none when only the fee was recorded (#779)', () => {
    const withTax = { amountMinor: 10_300, processingFeeMinor: 236, processingFeeTaxMinor: 36 };
    expect(decideCancellationCost(facts(withTax, 'ORGANIZER'))).toMatchObject({
      amountMinor: 236,
      providerTaxMinor: 36,
    });
    expect(decideCancellationCost(facts(known, 'ORGANIZER'))).toMatchObject({
      providerTaxMinor: null,
    });
    expect(
      decideCancellationCost(
        facts({ ...unknown, processingFeeTaxMinor: 36 } as never, 'ORGANIZER'),
      ),
    ).toMatchObject({ amountMinor: null, providerTaxMinor: null });
  });

  it('ETicketsGo bears it, fee known: ABSORBED, the figure still recorded', () => {
    expect(decideCancellationCost(facts(known, 'PLATFORM'))).toMatchObject({
      kind: 'RECORD',
      status: 'ABSORBED',
      costBearer: 'PLATFORM',
      amountMinor: 243,
    });
  });

  it('fee not recorded yet: PENDING with the bearer (never an estimate)', () => {
    expect(decideCancellationCost(facts(unknown, 'ORGANIZER'))).toMatchObject({
      status: 'PENDING',
      costBearer: 'ORGANIZER',
      amountMinor: null,
    });
    expect(decideCancellationCost(facts(unknown, 'PLATFORM'))).toMatchObject({
      status: 'PENDING',
      costBearer: 'PLATFORM',
    });
  });

  it('nobody decided: UNDECIDED, never charged, the figure kept when known', () => {
    expect(decideCancellationCost(facts(known, null))).toMatchObject({
      status: 'UNDECIDED',
      costBearer: null,
      amountMinor: 243,
    });
    expect(decideCancellationCost(facts(unknown, null))).toMatchObject({
      status: 'UNDECIDED',
      amountMinor: null,
    });
  });

  it('cash, counter and free bookings: nothing to record', () => {
    expect(
      decideCancellationCost({ paymentMethod: 'CASH', payment: null, costBearer: 'ORGANIZER' })
        .kind,
    ).toBe('NONE');
    expect(
      decideCancellationCost({ paymentMethod: 'ONLINE', payment: null, costBearer: 'ORGANIZER' })
        .kind,
    ).toBe('NONE');
    expect(
      decideCancellationCost(facts({ amountMinor: 0, processingFeeMinor: null }, 'ORGANIZER')).kind,
    ).toBe('NONE');
  });
});

describe('who bears it (owner rules 2026-12-13)', () => {
  it('a) organizer cancels and b) admin, organizer fault: the organizer', () => {
    expect(costBearerFor('ORGANIZER_CANCELLED')).toBe('ORGANIZER');
    expect(costBearerFor('ADMIN_ORGANIZER_FAULT')).toBe('ORGANIZER');
  });

  it('c) admin, ETicketsGo fault: the platform', () => {
    expect(costBearerFor('ADMIN_PLATFORM_FAULT')).toBe('PLATFORM');
  });

  it('d) another reason: exactly the admin choice, and a choice is required', () => {
    expect(costBearerFor('ADMIN_OTHER', 'ORGANIZER')).toBe('ORGANIZER');
    expect(costBearerFor('ADMIN_OTHER', 'PLATFORM')).toBe('PLATFORM');
    expect(() => costBearerFor('ADMIN_OTHER')).toThrow(/Choose who bears/);
    expect(() => costBearerFor('ADMIN_OTHER', null)).toThrow(/Choose who bears/);
  });

  it('a fixed responsibility refuses a contradicting choice', () => {
    expect(() => costBearerFor('ADMIN_PLATFORM_FAULT', 'ORGANIZER')).toThrow();
    expect(() => costBearerFor('ADMIN_ORGANIZER_FAULT', 'PLATFORM')).toThrow();
    expect(() => costBearerFor('ORGANIZER_CANCELLED', 'PLATFORM')).toThrow();
  });

  it('an organizer cancel always records (a); the organizer form cannot carry a bearer', () => {
    expect(organizerDecision('u1', 'rain')).toEqual({
      responsibility: 'ORGANIZER_CANCELLED',
      costBearer: 'ORGANIZER',
      reason: 'rain',
      actorUserId: 'u1',
    });
    const parsed = cancelShowSchema.parse({
      reason: 'Artist unwell',
      responsibility: 'ADMIN_PLATFORM_FAULT',
      costBearer: 'PLATFORM',
    }) as Record<string, unknown>;
    expect(parsed.responsibility).toBeUndefined();
    expect(parsed.costBearer).toBeUndefined();
  });

  it('the admin cancel form: a choice from (b)/(c)/(d), a reason, a bearer only for (d)', () => {
    const ok = (v: unknown) => adminCancelEventSchema.safeParse(v).success;
    expect(ok({ responsibility: 'ADMIN_PLATFORM_FAULT', reason: 'Our checkout outage' })).toBe(
      true,
    );
    expect(
      ok({
        responsibility: 'ADMIN_OTHER',
        costBearer: 'PLATFORM',
        reason: 'Venue flooded by rain',
      }),
    ).toBe(true);
    // No choice, (a) offered to an admin, a short reason, (d) without a bearer, a bearer on (c).
    expect(ok({ reason: 'Our checkout outage' })).toBe(false);
    expect(ok({ responsibility: 'ORGANIZER_CANCELLED', reason: 'Our checkout outage' })).toBe(
      false,
    );
    expect(ok({ responsibility: 'ADMIN_PLATFORM_FAULT', reason: 'short' })).toBe(false);
    expect(ok({ responsibility: 'ADMIN_OTHER', reason: 'Venue flooded by rain' })).toBe(false);
    expect(
      ok({
        responsibility: 'ADMIN_PLATFORM_FAULT',
        costBearer: 'ORGANIZER',
        reason: 'Our checkout outage',
      }),
    ).toBe(false);
    expect(
      adminDecision(
        { responsibility: 'ADMIN_ORGANIZER_FAULT', reason: 'Organizer no-show' },
        'admin1',
      ),
    ).toMatchObject({ responsibility: 'ADMIN_ORGANIZER_FAULT', costBearer: 'ORGANIZER' });
  });

  it('status and hold: only an organizer-borne or undecided cost holds the booking', () => {
    expect(statusFor('ORGANIZER', true)).toBe('CHARGED');
    expect(statusFor('PLATFORM', true)).toBe('ABSORBED');
    expect(statusFor('ORGANIZER', false)).toBe('PENDING');
    expect(statusFor(null, true)).toBe('UNDECIDED');
    expect(holdsBooking({ status: 'UNDECIDED', costBearer: null })).toBe(true);
    expect(holdsBooking({ status: 'PENDING', costBearer: 'ORGANIZER' })).toBe(true);
    expect(holdsBooking({ status: 'PENDING', costBearer: 'PLATFORM' })).toBe(false);
    expect(holdsBooking({ status: 'CHARGED', costBearer: 'ORGANIZER' })).toBe(false);
    expect(holdsBooking({ status: 'ABSORBED', costBearer: 'PLATFORM' })).toBe(false);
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
      method: null,
      international: null,
    });
  });

  it('Razorpay: how the buyer paid and whether it was international, when stated (#779)', () => {
    expect(
      razorpayProcessingFee({
        status: 'captured',
        currency: 'INR',
        fee: 4_598,
        tax: 0,
        method: 'CARD',
        international: true,
      }),
    ).toMatchObject({ method: 'card', international: true });
    expect(
      razorpayProcessingFee({
        status: 'captured',
        currency: 'INR',
        fee: 484,
        tax: 74,
        method: 'upi',
      }),
    ).toMatchObject({ method: 'upi', international: null, taxMinor: 74 });
  });

  it('Stripe: the method, and a card from outside the account country is international', () => {
    const bt = { id: 'txn_1', currency: 'usd', fee: 94, fee_details: [] };
    expect(
      stripeProcessingFee(bt, {
        payment_method_details: { type: 'card', card: { country: 'GB' } },
      }),
    ).toMatchObject({ method: 'card', international: true });
    expect(
      stripeProcessingFee(bt, {
        payment_method_details: { type: 'card', card: { country: 'US' } },
      }),
    ).toMatchObject({ method: 'card', international: false });
    expect(stripeProcessingFee(bt)).toMatchObject({ method: null, international: null });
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
      method: null,
      international: null,
    });
  });

  it('Stripe: no balance transaction yet is NOT_YET', () => {
    expect(stripeProcessingFee(null).kind).toBe('NOT_YET');
    expect(stripeProcessingFee('txn_unexpanded').kind).toBe('NOT_YET');
  });
});
