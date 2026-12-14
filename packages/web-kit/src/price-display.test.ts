import { describe, expect, it } from 'vitest';
import {
  allInFeesMinor,
  headlinePriceMinor,
  isAllInDisplay,
  preQuoteTotalMinor,
  seatMapPriceMinor,
} from './price-display';

describe('all-in price display helpers (#785)', () => {
  it('reads only all_in as all-in; an older API (absent) is itemised', () => {
    expect(isAllInDisplay('all_in')).toBe(true);
    expect(isAllInDisplay('itemised')).toBe(false);
    expect(isAllInDisplay(undefined)).toBe(false);
    expect(isAllInDisplay(null)).toBe(false);
  });

  it('a US ticket leads with its all-in price; an Indian one with its face price, as before', () => {
    expect(headlinePriceMinor({ priceMinor: 2_500, allInPriceMinor: 2_703 }, 'all_in')).toBe(2_703);
    expect(headlinePriceMinor({ priceMinor: 49_900, allInPriceMinor: null }, 'itemised')).toBe(
      49_900,
    );
    // Itemised ignores an all-in figure even if one were sent.
    expect(headlinePriceMinor({ priceMinor: 49_900, allInPriceMinor: 51_918 }, 'itemised')).toBe(
      49_900,
    );
    // All-in without the figure (an older API) falls back to the face price.
    expect(headlinePriceMinor({ priceMinor: 2_500 }, 'all_in')).toBe(2_500);
  });

  it('the seat map draws a face price as its all-in price only in an all-in market', () => {
    const us = { priceDisplayMode: 'all_in' as const, allInPriceMinorByPrice: { '2500': 2_703 } };
    expect(seatMapPriceMinor(2_500, us)).toBe(2_703);
    expect(seatMapPriceMinor(9_999, us)).toBe(9_999);
    expect(
      seatMapPriceMinor(2_500, { priceDisplayMode: 'itemised', allInPriceMinorByPrice: null }),
    ).toBe(2_500);
    expect(seatMapPriceMinor(2_500, null)).toBe(2_500);
  });

  it('the fees line is the difference, and nothing when there is none', () => {
    expect(allInFeesMinor({ priceMinor: 2_500, allInPriceMinor: 2_703 })).toBe(203);
    expect(allInFeesMinor({ priceMinor: 0, allInPriceMinor: 0 })).toBeNull();
    expect(allInFeesMinor({ priceMinor: 2_500 })).toBeNull();
  });
});

describe('pre-quote total (#785 review)', () => {
  const tickets = [{ priceMinor: 2_500, allInPriceMinor: 2_702, quantity: 2 }];
  it('India: the face subtotal and extras, as before', () => {
    expect(preQuoteTotalMinor({ mode: 'itemised', tickets, extrasMinor: 300 })).toBe(5_300);
  });
  it('US: never the face subtotal - the all-in prices, or nothing with extras in the cart', () => {
    expect(preQuoteTotalMinor({ mode: 'all_in', tickets })).toBe(5_404);
    expect(preQuoteTotalMinor({ mode: 'all_in', tickets, extrasMinor: 300 })).toBeNull();
    expect(preQuoteTotalMinor({ mode: 'all_in', tickets: [] })).toBe(0);
  });
});
