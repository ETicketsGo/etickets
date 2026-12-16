import { feeLines, includedTaxMinor } from '../fee-lines';
import { quoteSchema, type FeeBreakdown } from '../schema';

/** The QA quote for one Slow Coffee seat, 2026-10-24. */
const qaQuote = {
  fees: {
    currency: 'INR',
    subtotalMinor: 149900,
    discountMinor: 0,
    netSubtotalMinor: 149900,
    bookingFeeMinor: 2000,
    paymentFeeMinor: 3038,
    customerFeeMinor: 5038,
    organizerFeeMinor: 0,
    taxLines: [],
    taxMinor: 0,
    totalMinor: 154938,
  },
  coupon: { code: null, applied: false },
};

const fees = (over: Partial<FeeBreakdown> = {}): FeeBreakdown => ({
  ...quoteSchema.parse(qaQuote).fees,
  ...over,
});

describe('quote', () => {
  it('parses the real QA quote', () => {
    expect(quoteSchema.parse(qaQuote).fees.totalMinor).toBe(154938);
  });
});

describe('fee lines', () => {
  it('keeps the payment processing fee on its own line', () => {
    // Owner rule: never inside "Convenience fees".
    expect(feeLines(fees())).toEqual([
      { label: 'Convenience fees', minor: 2000 },
      { label: 'Payment processing fee', minor: 3038 },
    ]);
  });

  it('shows one total when the parts do not add up to what the buyer pays', () => {
    expect(feeLines(fees({ customerFeeMinor: 2000 }))).toEqual([{ label: 'Fees', minor: 2000 }]);
  });

  it('shows no fee line when the organizer absorbs every fee', () => {
    expect(feeLines(fees({ customerFeeMinor: 0 }))).toEqual([]);
  });

  it('shows a discount as a negative line and tax as its own line', () => {
    // An older API: no taxLines, and taxMinor was only ever added tax.
    const lines = feeLines(fees({ discountMinor: 10000, taxMinor: 907, taxLines: undefined }));
    expect(lines[0]).toEqual({ label: 'Discount', minor: -10000 });
    expect(lines.at(-1)).toEqual({ label: 'Tax', minor: 907 });
  });

  /** The rule the screen relies on: Tickets - discount + every line = Total. */
  const adds = (f: FeeBreakdown) =>
    f.subtotalMinor + feeLines(f).reduce((sum, l) => sum + l.minor, 0) === f.totalMinor;

  it('India, GST inside the ticket price: no tax line, and the lines add up to the total', () => {
    // Rs 250 ticket with 18% GST inside it (Rs 38.14), Rs 20 fee + Rs 5.10 payment fee.
    const f = fees({
      subtotalMinor: 25000,
      netSubtotalMinor: 25000,
      bookingFeeMinor: 2000,
      paymentFeeMinor: 510,
      customerFeeMinor: 2510,
      taxLines: [
        { label: 'CGST', rateBasisPoints: 900, amountMinor: 1907, inclusive: true },
        { label: 'SGST', rateBasisPoints: 900, amountMinor: 1907, inclusive: true },
      ],
      taxMinor: 3814,
      totalMinor: 27510,
    });
    expect(feeLines(f).some((l) => /GST|Tax/.test(l.label))).toBe(false);
    expect(includedTaxMinor(f)).toBe(3814);
    expect(adds(f)).toBe(true);
  });

  it('US, sales tax added on top: its own line with the rate, and the lines add up', () => {
    const f = fees({
      currency: 'USD',
      subtotalMinor: 5000,
      netSubtotalMinor: 5000,
      bookingFeeMinor: 0,
      paymentFeeMinor: 0,
      customerFeeMinor: 0,
      taxLines: [{ label: 'Sales tax', rateBasisPoints: 825, amountMinor: 413, inclusive: false }],
      taxMinor: 413,
      totalMinor: 5413,
    });
    expect(feeLines(f)).toEqual([{ label: 'Sales tax 8.25%', minor: 413 }]);
    expect(includedTaxMinor(f)).toBe(0);
    expect(adds(f)).toBe(true);
  });

  it('a mix: GST on tickets included, GST on the fee added', () => {
    const f = fees({
      subtotalMinor: 25000,
      netSubtotalMinor: 25000,
      bookingFeeMinor: 2000,
      paymentFeeMinor: 0,
      customerFeeMinor: 2000,
      taxLines: [
        { label: 'GST', rateBasisPoints: 1800, amountMinor: 3814, inclusive: true },
        { label: 'GST', rateBasisPoints: 1800, amountMinor: 360, inclusive: false },
      ],
      taxMinor: 4174,
      totalMinor: 27360,
    });
    expect(feeLines(f).at(-1)).toEqual({ label: 'GST 18%', minor: 360 });
    expect(adds(f)).toBe(true);
  });

  it('a maintenance charge is a line only when it is added', () => {
    const added = fees({
      maintenanceMinor: 300,
      maintenanceTreatment: 'ADDED_TO_TICKET_PRICE',
      totalMinor: 155238,
    });
    expect(feeLines(added)).toContainEqual({ label: 'Maintenance charge', minor: 300 });
    expect(adds(added)).toBe(true);
    const included = fees({
      maintenanceMinor: 300,
      maintenanceTreatment: 'INCLUDED_IN_TICKET_PRICE',
    });
    expect(feeLines(included).some((l) => l.label === 'Maintenance charge')).toBe(false);
    expect(adds(included)).toBe(true);
  });

  it('the "ticket prices include" note leaves out inclusive tax on the fee', () => {
    const f = fees({
      taxLines: [
        {
          label: 'GST',
          rateBasisPoints: 1800,
          amountMinor: 3814,
          inclusive: true,
          basis: 'TICKETS',
        },
        { label: 'GST', rateBasisPoints: 1800, amountMinor: 305, inclusive: true, basis: 'FEES' },
      ],
      taxMinor: 4119,
    });
    expect(includedTaxMinor(f)).toBe(3814);
    expect(adds(f)).toBe(true);
  });
});
