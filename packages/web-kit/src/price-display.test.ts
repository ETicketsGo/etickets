import { describe, expect, it } from 'vitest';
import {
  allInFeesMinor,
  headlinePriceMinor,
  isAllInDisplay,
  listingIncludesFees,
  listingNeedsPlusFees,
  preQuoteTotalMinor,
  seatMapPriceMinor,
  ticketIncludesFees,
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
    // No all-in figure for a price (the API failed closed): null, and the map says "+ fees" -
    // never the face price as if it were the total.
    expect(seatMapPriceMinor(9_999, us)).toBeNull();
    expect(seatMapPriceMinor(0, us)).toBe(0);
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
  it('US: no figure while any paid ticket has no all-in price (fail closed)', () => {
    expect(
      preQuoteTotalMinor({
        mode: 'all_in',
        tickets: [...tickets, { priceMinor: 4_000, allInPriceMinor: null, quantity: 1 }],
      }),
    ).toBeNull();
    // An unselected or free ticket without one does not block the total.
    expect(
      preQuoteTotalMinor({
        mode: 'all_in',
        tickets: [...tickets, { priceMinor: 0, quantity: 1 }],
      }),
    ).toBe(5_404);
  });
});

describe('fail closed: a price without its fees says so (#785 review, round 3)', () => {
  it('a listing is "incl. fees" only when the API says so, "+ fees" otherwise in the US', () => {
    expect(listingIncludesFees({ priceDisplayMode: 'all_in', fromPriceIncludesFees: true })).toBe(
      true,
    );
    expect(listingNeedsPlusFees({ priceDisplayMode: 'all_in', fromPriceIncludesFees: false })).toBe(
      true,
    );
    // An API that did not say: not claimed as the total.
    expect(listingIncludesFees({ priceDisplayMode: 'all_in' })).toBe(false);
    expect(listingNeedsPlusFees({ priceDisplayMode: 'all_in' })).toBe(true);
    // India: neither label, exactly as before.
    expect(listingIncludesFees({ priceDisplayMode: 'itemised' })).toBe(false);
    expect(listingNeedsPlusFees({ priceDisplayMode: 'itemised' })).toBe(false);
    expect(listingNeedsPlusFees({})).toBe(false);
  });

  it('a ticket includes fees only with its all-in price (or when free)', () => {
    expect(ticketIncludesFees({ priceMinor: 2_500, allInPriceMinor: 2_703 }, 'all_in')).toBe(true);
    expect(ticketIncludesFees({ priceMinor: 2_500, allInPriceMinor: null }, 'all_in')).toBe(false);
    expect(ticketIncludesFees({ priceMinor: 0 }, 'all_in')).toBe(true);
    expect(ticketIncludesFees({ priceMinor: 2_500, allInPriceMinor: 2_703 }, 'itemised')).toBe(
      false,
    );
  });
});
