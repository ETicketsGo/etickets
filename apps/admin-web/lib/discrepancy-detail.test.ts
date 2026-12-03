import { describe, expect, it } from 'vitest';
import { describeDiscrepancy } from './discrepancy-detail';

describe('describeDiscrepancy', () => {
  it('formats minor units in the row currency, with Indian grouping for rupees', () => {
    const out = describeDiscrepancy('Amount differs: internal 12345600 vs provider 0.', 'INR');
    expect(out).toContain('₹1,23,456');
    expect(out).not.toContain('12345600');
  });

  it('formats dollars with dollar grouping', () => {
    expect(describeDiscrepancy('Amount differs: internal 165036 vs provider 0.', 'USD')).toContain(
      '$1,650.36',
    );
  });

  it('turns enum names into words, with no quoted constants', () => {
    const out = describeDiscrepancy(
      "Provider status is 'CANCELLED' but internal is SUCCEEDED.",
      'INR',
    );
    expect(out).toBe('The provider shows this payment as cancelled, but we have it as paid.');
  });

  it('names both currencies of a currency mismatch', () => {
    expect(describeDiscrepancy('Currency differs: internal INR vs provider USD.', 'INR')).toContain(
      'in INR, but the provider recorded USD',
    );
  });

  it('never guesses a currency: an amount with no known currency stays as stored', () => {
    const raw = 'Refund 15000 exceeds captured 10000.';
    expect(describeDiscrepancy(raw, null)).toBe(raw);
  });

  it('leaves an unrecognised sentence unchanged', () => {
    expect(describeDiscrepancy('Something new happened.', 'INR')).toBe('Something new happened.');
  });
});

/*
  2026-11-25: the stored sentence ended "refund the customer manually", and the item was closed by
  hand while the money was still held. The workflow now does the refund; the screen must not
  still tell a person to.
*/
describe('a capture no booking could take', () => {
  const legacy =
    'Provider captured 71298 INR (pay_U4RrIIi0rnq4FI) for booking cmww8dwk300gn12jgmi7myi11 (status EXPIRED), which cannot be paid. No tickets were issued; refund the customer manually.';
  const current =
    'Provider captured 71298 INR (pay_X) for booking b1 (status EXPIRED), which cannot be paid. No tickets were issued. The late-payment workflow verifies it with the provider, then restores the booking or refunds the customer in full; this item resolves itself with that evidence.';
  const twice =
    'Provider captured 5000 INR (pay_2) for booking b2, which was already paid under pay_1. The customer was charged twice; refund this capture manually.';

  it('never shows the obsolete manual-refund instruction, old or new wording', () => {
    for (const d of [legacy, current, twice]) {
      expect(describeDiscrepancy(d, 'INR')).not.toMatch(/manually/i);
    }
  });
  it('names the amount, payment, booking and why', () => {
    const t = describeDiscrepancy(legacy, 'INR');
    expect(t).toContain('pay_U4RrIIi0rnq4FI');
    expect(t).toContain('cmww8dwk300gn12jgmi7myi11');
    expect(t).toContain('status EXPIRED');
    expect(t).toMatch(/712\.98/);
  });
  it('says plainly when the customer was charged twice', () => {
    expect(describeDiscrepancy(twice, 'INR')).toMatch(/charged twice/);
  });
});
