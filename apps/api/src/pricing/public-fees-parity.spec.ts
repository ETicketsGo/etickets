import { PricingService } from './pricing.service';
import { PublicFeesService } from './public-fees.service';

/*
  The public estimate and checkout must be one implementation. Same rows, same lines: the
  platform fee and payment processing line `PricingService.quote` charges (attendee pays, no
  tax configured, no fee policy) equal what the Pricing & Fees page estimates.
*/
const rows = [
  { minMinor: 100, maxMinor: 9_999, feeMinor: 500, feeType: 'FIXED_PER_TICKET' },
  { minMinor: 10_000, maxMinor: 29_999, feeMinor: 1_000, feeType: 'FIXED_PER_TICKET' },
  { minMinor: 30_000, maxMinor: 59_999, feeMinor: 2_000, feeType: 'FIXED_PER_TICKET' },
  { minMinor: 60_000, maxMinor: 99_999, feeMinor: 3_000, feeType: 'FIXED_PER_TICKET' },
  { minMinor: 100_000, maxMinor: null, feeMinor: 500, feeType: 'COMBINED', feePercentBps: 300 },
].map((r, i) => ({
  id: `b${i}`,
  currency: 'INR',
  country: 'India',
  region: '*',
  active: true,
  feePercentBps: null,
  minFeeMinor: null,
  maxFeeMinor: null,
  ...r,
}));

const prisma = { feeRule: { findMany: jest.fn().mockResolvedValue(rows) } } as never;
const tax = {
  quote: jest.fn().mockResolvedValue({
    taxLines: [],
    taxMinor: 0,
    taxAddedMinor: 0,
    provider: 'manual',
    providerRef: null,
  }),
};
const checkout = new PricingService(prisma, tax as never, { get: () => undefined } as never);
const page = new PublicFeesService(prisma);

describe('public estimate == checkout quote', () => {
  it.each([
    [[{ unitPriceMinor: 5_000, quantity: 1 }], 0],
    [[{ unitPriceMinor: 8_000, quantity: 2 }], 0],
    [[{ unitPriceMinor: 29_999, quantity: 1 }], 0],
    [[{ unitPriceMinor: 30_000, quantity: 1 }], 1_000],
    [
      [
        { unitPriceMinor: 0, quantity: 2 },
        { unitPriceMinor: 75_000, quantity: 3 },
      ],
      0,
    ],
    [[{ unitPriceMinor: 100_000, quantity: 4 }], 5_000],
    [[{ unitPriceMinor: 0, quantity: 5 }], 0],
  ])('lines %j, discount %i', async (lines, discount) => {
    const subtotal = lines.reduce((s, l) => s + l.unitPriceMinor * l.quantity, 0);
    const q = await checkout.quote(
      subtotal,
      'CUSTOMER_PAYS' as never,
      discount,
      'INR',
      { country: 'India', region: 'Telangana' },
      lines,
    );
    const e = await page.estimate({ country: 'IN', lines, discountMinor: discount });
    expect(e.platformFeeMinor).toBe(q.bookingFeeMinor);
    expect(e.paymentProcessingMinor).toBe(q.paymentFeeMinor);
    expect(e.totalBeforeTaxMinor).toBe(q.totalMinor);
  });
});
