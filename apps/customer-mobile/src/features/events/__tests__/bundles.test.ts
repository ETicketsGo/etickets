import {
  bundleCount,
  bundleIncludesText,
  bundleLines,
  bundleMax,
  bundlePriceText,
  bundleSaveText,
  bundleSubtotalMinor,
  parseBundleLines,
  publicBundleSchema,
  type PublicBundle,
} from '../bundles';
import { bookingBarTotal, cartIsFree, preQuoteTotalMinor } from '@/features/pricing/price-display';
import { bundleItems } from '@/features/bookings/schema';

const bundle = (over: Partial<PublicBundle> = {}): PublicBundle => ({
  id: 'b1',
  name: 'QA TEST Family pack',
  description: null,
  currency: 'USD',
  priceFromMinor: 4000,
  savingsMinor: 500,
  maxPerOrder: 3,
  components: [
    { label: 'General', quantity: 2 },
    { label: 'Parking', quantity: 1 },
  ],
  ...over,
});
const fmt = (m: number) => `$${(m / 100).toFixed(2)}`;

describe('bundles', () => {
  it('parses the API payload, tolerating extra fields', () => {
    const p = publicBundleSchema.parse({
      ...bundle(),
      type: 'MIXED',
      pricingKind: 'FIXED',
      enabled: true,
      listTotalMinor: 4500,
      components: [
        { refId: 'x', isTicket: true, label: 'General', quantity: 2, listUnitPriceMinor: 1 },
      ],
    });
    expect(p.components).toEqual([{ label: 'General', quantity: 2 }]);
  });

  it('limits by the order cap only, as the website', () => {
    expect(bundleMax(bundle({ maxPerOrder: 3 }))).toBe(3);
    expect(bundleMax(bundle({ maxPerOrder: 0 }))).toBe(0);
  });

  it('builds the request lines the website sends, dropping zeros', () => {
    const list = [bundle(), bundle({ id: 'b2' })];
    const lines = bundleLines(list, { b1: 0, b2: 2 });
    expect(lines).toEqual([{ bundleId: 'b2', quantity: 2 }]);
    expect(bundleCount(lines)).toBe(2);
    expect(bundleSubtotalMinor(list, { b1: 1, b2: 2 })).toBe(12000);
  });

  it('shows a face price and a saving where prices are itemised', () => {
    expect(bundlePriceText(bundle(), 'itemised', fmt)).toBe('$40.00');
    expect(bundleSaveText(bundle(), null, fmt)).toBe('save $5.00');
    expect(bundleIncludesText(bundle())).toBe('Includes 2x General, 1x Parking');
    expect(bundleIncludesText(bundle({ components: [] }))).toBeNull();
  });

  it('shows NO number and no saving in an all-in market', () => {
    expect(bundlePriceText(bundle(), 'all_in', fmt)).toBe('Price shown at checkout');
    expect(bundleSaveText(bundle(), 'all_in', fmt)).toBeNull();
  });

  it('never shows a total below the charge: no stand-in number in an all-in cart', () => {
    const tickets = [{ priceMinor: 1000, allInPriceMinor: 1150, quantity: 1 }];
    expect(preQuoteTotalMinor(tickets, 'all_in', 4000)).toBeNull();
    expect(
      bookingBarTotal({ quotedTotalMinor: 5600, fallbackTotalMinor: null, mode: 'all_in' }).minor,
    ).toBe(5600);
  });

  it('ignores malformed bundle route params', () => {
    expect(parseBundleLines(undefined)).toEqual([]);
    expect(parseBundleLines('nope')).toEqual([]);
    expect(
      parseBundleLines(
        JSON.stringify([
          { bundleId: 'a', quantity: 1 },
          { bundleId: 1, quantity: 1 },
          { bundleId: 'b', quantity: 0 },
        ]),
      ),
    ).toEqual([{ bundleId: 'a', quantity: 1 }]);
  });

  it('lists bundle lines on a booking, not add-ons or tickets', () => {
    const items = [
      { kind: 'TICKET', quantity: 2, ticketType: { name: 'General' } },
      { kind: 'ADDON', quantity: 1, addOn: { name: 'Parking' } },
      { kind: 'BUNDLE', quantity: 2, bundle: { name: 'Family pack' } },
    ];
    expect(bundleItems({ items })).toEqual([{ name: 'Family pack', quantity: 2 }]);
    expect(bundleItems({ items: null })).toEqual([]);
  });
});

describe('cartIsFree', () => {
  it('a free event with nothing extra is free before any quote', () => {
    expect(cartIsFree({ eventIsFree: true, hasExtras: false, quotedTotalMinor: undefined })).toBe(
      true,
    );
  });
  it('a free event with a paid extra is not free once quoted above zero', () => {
    expect(cartIsFree({ eventIsFree: true, hasExtras: true, quotedTotalMinor: 1500 })).toBe(false);
  });
  it('with extras and no quote yet, never claims "free"', () => {
    expect(cartIsFree({ eventIsFree: true, hasExtras: true, quotedTotalMinor: undefined })).toBe(
      false,
    );
  });
  it('a free extra on a free event is free by the quote', () => {
    expect(cartIsFree({ eventIsFree: true, hasExtras: true, quotedTotalMinor: 0 })).toBe(true);
  });
  it('a paid event whose quote is zero (full discount) is free', () => {
    expect(cartIsFree({ eventIsFree: false, hasExtras: false, quotedTotalMinor: 0 })).toBe(true);
  });
});

describe('pre-quote total with an extra that is not loaded', () => {
  it('shows no number in any market rather than a figure below the charge', () => {
    const t = { priceMinor: 2000, allInPriceMinor: 2200, quantity: 1 };
    expect(preQuoteTotalMinor([t], 'all_in', null)).toBeNull();
    expect(preQuoteTotalMinor([t], 'itemised', null)).toBeNull();
    expect(preQuoteTotalMinor([], 'all_in', null)).toBeNull();
  });
});
