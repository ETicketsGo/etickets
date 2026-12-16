import {
  addOnCount,
  addOnLines,
  addOnMax,
  addOnPriceText,
  addOnSubtotalMinor,
  publicAddOnSchema,
  type PublicAddOn,
} from '../add-ons';
import { bookingBarTotal, preQuoteTotalMinor } from '@/features/pricing/price-display';

const addOn = (over: Partial<PublicAddOn>): PublicAddOn => ({
  id: 'a1',
  type: 'PARKING',
  name: 'Parking',
  description: null,
  priceMinor: 1500,
  currency: 'USD',
  imageUrl: null,
  maxPerOrder: 4,
  remaining: null,
  soldOut: false,
  ...over,
});

describe('how many of an add-on can be chosen', () => {
  it('is the per-order cap when stock is unlimited', () => {
    expect(addOnMax(addOn({}))).toBe(4);
  });
  it('is what is left when that is lower', () => {
    expect(addOnMax(addOn({ remaining: 2 }))).toBe(2);
    expect(addOnMax(addOn({ remaining: 9 }))).toBe(4);
  });
  it('is none when sold out or nothing remains', () => {
    expect(addOnMax(addOn({ soldOut: true, remaining: 3 }))).toBe(0);
    expect(addOnMax(addOn({ remaining: 0 }))).toBe(0);
    expect(addOnMax(addOn({ remaining: -1 }))).toBe(0);
  });
});

describe('the request lines (as the website sends them)', () => {
  const list = [addOn({ id: 'a1' }), addOn({ id: 'a2', name: 'Poster' }), addOn({ id: 'a3' })];
  it('carries only chosen add-ons as { addOnId, quantity }', () => {
    expect(addOnLines(list, { a1: 2, a2: 0, a3: 1 })).toEqual([
      { addOnId: 'a1', quantity: 2 },
      { addOnId: 'a3', quantity: 1 },
    ]);
  });
  it('is empty when nothing is chosen', () => {
    expect(addOnLines(list, {})).toEqual([]);
    expect(addOnCount([])).toBe(0);
  });
  it('counts units and sums the face subtotal', () => {
    expect(addOnCount(addOnLines(list, { a1: 2, a3: 1 }))).toBe(3);
    expect(addOnSubtotalMinor(list, { a1: 2, a3: 1 })).toBe(4500);
  });
});

describe('add-on price: US all-in rule', () => {
  const fmt = (m: number) => `$${(m / 100).toFixed(2)}`;
  it('itemised markets show the face price', () => {
    expect(addOnPriceText(addOn({}), 'itemised', fmt)).toBe('$15.00');
    expect(addOnPriceText(addOn({}), undefined, fmt)).toBe('$15.00');
  });
  it('an all-in market shows NO number: the quote prices it', () => {
    expect(addOnPriceText(addOn({}), 'all_in', fmt)).toBe('Price shown at checkout');
  });
  it('a free add-on says so in any market', () => {
    expect(addOnPriceText(addOn({ priceMinor: 0 }), 'all_in', fmt)).toBe('Free');
    expect(addOnPriceText(addOn({ priceMinor: 0 }), 'itemised', fmt)).toBe('Free');
  });
});

describe('never a total lower than the charge', () => {
  const ticket = { priceMinor: 2400, allInPriceMinor: 2700, quantity: 2 };
  it('all-in with an add-on has no stand-in total until the quote arrives', () => {
    expect(preQuoteTotalMinor([ticket], 'all_in', 1500)).toBeNull();
    const bar = bookingBarTotal({
      quotedTotalMinor: null,
      fallbackTotalMinor: null,
      mode: 'all_in',
    });
    expect(bar.minor).toBeNull();
  });
  it('all-in without add-ons is unchanged', () => {
    expect(preQuoteTotalMinor([ticket], 'all_in')).toBe(5400);
    expect(preQuoteTotalMinor([ticket], 'all_in', 0)).toBe(5400);
  });
  it('itemised adds the add-ons at face price, before fees', () => {
    expect(preQuoteTotalMinor([ticket], 'itemised', 1500)).toBe(2 * 2400 + 1500);
  });
  it('the quote, once it arrives, wins', () => {
    expect(
      bookingBarTotal({ quotedTotalMinor: 7123, fallbackTotalMinor: null, mode: 'all_in' }),
    ).toEqual({ minor: 7123, note: 'fees and taxes included' });
  });
});

describe('contract', () => {
  it('reads what GET /public/events/:id/addons sends', () => {
    expect(
      publicAddOnSchema.parse({
        id: 'a',
        type: 'PARKING',
        name: 'Parking',
        description: null,
        priceMinor: 1500,
        currency: 'USD',
        imageUrl: null,
        maxPerOrder: 4,
        remaining: null,
        soldOut: false,
      }).name,
    ).toBe('Parking');
  });
});
