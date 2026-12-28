import { describe, expect, it } from 'vitest';
import {
  allInFeesMinor,
  headlinePriceMinor,
  isAllInDisplay,
  listingIncludesFees,
  listingPriceWithheld,
  cardPriceFromTicket,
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

describe('fail closed: no number when there is no honest all-in figure (#785 phase 2)', () => {
  it('a listing is "incl. fees" only when the API says so; otherwise no number in the US', () => {
    expect(listingIncludesFees({ priceDisplayMode: 'all_in', fromPriceIncludesFees: true })).toBe(
      true,
    );
    // The API withheld the price: no number.
    expect(
      listingPriceWithheld({
        priceDisplayMode: 'all_in',
        fromPriceMinor: null,
        fromPriceIncludesFees: false,
        fromPriceWithheld: true,
      }),
    ).toBe(true);
    // A paid number the API does not vouch for as all-in (a card saved before): no number.
    expect(
      listingPriceWithheld({
        priceDisplayMode: 'all_in',
        fromPriceMinor: 2_500,
        fromPriceIncludesFees: false,
      }),
    ).toBe(true);
    expect(listingPriceWithheld({ priceDisplayMode: 'all_in', fromPriceMinor: 2_500 })).toBe(true);
    expect(listingIncludesFees({ priceDisplayMode: 'all_in' })).toBe(false);
    // An all-in figure, a free event, or no ticket at all: not withheld.
    expect(
      listingPriceWithheld({
        priceDisplayMode: 'all_in',
        fromPriceMinor: 2_703,
        fromPriceIncludesFees: true,
      }),
    ).toBe(false);
    expect(listingPriceWithheld({ priceDisplayMode: 'all_in', fromPriceMinor: 0 })).toBe(false);
    expect(listingPriceWithheld({ priceDisplayMode: 'all_in', fromPriceMinor: null })).toBe(false);
    // India: never withheld, never labelled, exactly as before.
    expect(listingIncludesFees({ priceDisplayMode: 'itemised' })).toBe(false);
    expect(
      listingPriceWithheld({
        priceDisplayMode: 'itemised',
        fromPriceMinor: 49_900,
        fromPriceWithheld: true,
      }),
    ).toBe(false);
    expect(listingPriceWithheld({ fromPriceMinor: 49_900 })).toBe(false);
  });

  it('a saved card from an event page is all-in, withheld, or (India) the face price', () => {
    expect(cardPriceFromTicket({ priceMinor: 2_500, allInPriceMinor: 2_703 }, 'all_in')).toEqual({
      fromPriceMinor: 2_703,
      fromPriceIncludesFees: true,
      fromPriceWithheld: false,
    });
    // No all-in figure: no number is stored, so the saved card can never show the face price.
    expect(cardPriceFromTicket({ priceMinor: 2_500, allInPriceMinor: null }, 'all_in')).toEqual({
      fromPriceMinor: null,
      fromPriceIncludesFees: false,
      fromPriceWithheld: true,
    });
    expect(cardPriceFromTicket({ priceMinor: 0 }, 'all_in')).toEqual({
      fromPriceMinor: 0,
      fromPriceIncludesFees: true,
      fromPriceWithheld: false,
    });
    expect(cardPriceFromTicket({ priceMinor: 49_900, allInPriceMinor: null }, 'itemised')).toEqual({
      fromPriceMinor: 49_900,
      fromPriceIncludesFees: false,
      fromPriceWithheld: false,
    });
    expect(cardPriceFromTicket(null, 'all_in').fromPriceMinor).toBeNull();
  });

  it('a US number shown is never below the all-in figure for one ticket', () => {
    for (const allIn of [2_703, 1_836, 101]) {
      const t = { priceMinor: 2_500, allInPriceMinor: allIn };
      const card = cardPriceFromTicket(t, 'all_in');
      expect(card.fromPriceMinor).toBe(allIn);
      expect(headlinePriceMinor(t, 'all_in')).toBe(allIn);
    }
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
