import {
  bookingBarTotal,
  fromTicketMinor,
  listingPrice,
  listingPriceText,
  preQuoteTotalMinor,
  seatPriceMinor,
  seatSelectionDisplayTotal,
  ticketPrice,
} from '../price-display';
import { eventSummarySchema } from '@/features/discovery/schema';
import { eventDetailSchema } from '@/features/events/schema';
import { publicShowSchema } from '@/features/cinema/movie-schema';
import { seatMapSchema } from '@/features/cinema/schema';
import { eventSummarySchema as releasedCard } from '../fixtures/released-discovery-schema';
import { eventDetailSchema as releasedDetail } from '../fixtures/released-events-schema';
import { publicShowSchema as releasedShow } from '../fixtures/released-movie-schema';
import { seatMapSchema as releasedSeatMap } from '../fixtures/released-cinema-schema';
import { releasedCardPrice, releasedTicketPrice } from '../fixtures/released-card';

const usd = (m: number) => `$${(m / 100).toFixed(2)}`;
const text = (c: Parameters<typeof listingPriceText>[0]) => listingPriceText(c, usd);

describe('listing prices (cards, showtimes)', () => {
  it('US with an all-in figure says "From $X incl. fees"', () => {
    expect(
      text({ fromPriceMinor: 2703, priceDisplayMode: 'all_in', fromPriceIncludesFees: true }),
    ).toBe('From $27.03 incl. fees');
  });
  it('US free is Free', () => {
    expect(text({ fromPriceMinor: 0, priceDisplayMode: 'all_in' })).toBe('Free');
  });
  it('US withheld shows "See prices" and no number', () => {
    expect(
      text({ fromPriceMinor: null, priceDisplayMode: 'all_in', fromPriceWithheld: true }),
    ).toBe('See prices');
  });
  it('US number without includesFees never shows the face price', () => {
    const t = text({ fromPriceMinor: 2500, priceDisplayMode: 'all_in' });
    expect(t).toBe('See prices');
    expect(t).not.toMatch(/\d/);
  });
  it('US null and not withheld shows nothing', () => {
    expect(listingPrice({ fromPriceMinor: null, priceDisplayMode: 'all_in' })).toEqual({
      kind: 'none',
    });
  });
  it('India, itemised and absent mode behave exactly as before', () => {
    for (const mode of [undefined, null, 'itemised', 'something_new']) {
      for (const minor of [null, 0, 49900]) {
        expect(
          text({ fromPriceMinor: minor, priceDisplayMode: mode, fromPriceIncludesFees: true }),
        ).toBe(minor == null ? null : minor === 0 ? 'Free' : `From ${usd(minor)}`);
        expect(
          listingPrice({ fromPriceMinor: minor, priceDisplayMode: mode }).kind === 'from',
        ).toBe(minor != null && minor !== 0);
      }
    }
  });
});

describe('ticket prices (event screen)', () => {
  const t = { priceMinor: 2500, allInPriceMinor: 2703 };
  it('US shows the all-in with a ticket + fees split', () => {
    expect(ticketPrice(t, 'all_in')).toEqual({
      kind: 'amount',
      minor: 2703,
      ticketMinor: 2500,
      feesMinor: 203,
    });
  });
  it('US never shows a number below the all-in for one ticket', () => {
    const p = ticketPrice(t, 'all_in');
    expect(p.kind === 'amount' && p.minor >= t.allInPriceMinor).toBe(true);
  });
  it('US missing all-in means no number', () => {
    expect(ticketPrice({ priceMinor: 2500 }, 'all_in')).toEqual({ kind: 'at-checkout' });
    expect(ticketPrice({ priceMinor: 2500, allInPriceMinor: null }, 'all_in').kind).toBe(
      'at-checkout',
    );
  });
  it('free is Free in every mode', () => {
    expect(ticketPrice({ priceMinor: 0 }, 'all_in')).toEqual({ kind: 'free' });
    expect(ticketPrice({ priceMinor: 0 }, 'itemised')).toEqual({ kind: 'free' });
  });
  it('itemised ignores allInPriceMinor and shows the face price', () => {
    expect(ticketPrice(t, 'itemised')).toEqual({
      kind: 'amount',
      minor: 2500,
      ticketMinor: null,
      feesMinor: null,
    });
    expect(ticketPrice(t, undefined).kind).toBe('amount');
  });
  it('"From" is the cheapest-by-face ticket all-in, or nothing if it has none', () => {
    const tickets = [
      { priceMinor: 4000, allInPriceMinor: 4300 },
      { priceMinor: 2500, allInPriceMinor: 2703 },
    ];
    expect(fromTicketMinor(tickets, 'all_in')).toBe(2703);
    expect(fromTicketMinor([{ priceMinor: 2500 }, tickets[0]], 'all_in')).toBeNull();
    expect(fromTicketMinor(tickets, 'itemised')).toBe(2500);
    expect(fromTicketMinor([{ priceMinor: 0 }, tickets[0]], 'all_in')).toBe(0);
    expect(fromTicketMinor([], 'all_in')).toBeNull();
  });
  it('pre-quote total sums all-in x qty, and is null if a paid ticket lacks one', () => {
    const a = { priceMinor: 2500, allInPriceMinor: 2703, quantity: 2 };
    const b = { priceMinor: 1000, quantity: 1 };
    expect(preQuoteTotalMinor([a], 'all_in')).toBe(5406);
    expect(preQuoteTotalMinor([a, b], 'all_in')).toBeNull();
    expect(preQuoteTotalMinor([a, { priceMinor: 0, quantity: 3 }], 'all_in')).toBe(5406);
    expect(preQuoteTotalMinor([a, b], 'itemised')).toBe(6000);
    expect(preQuoteTotalMinor([a, b], undefined)).toBe(6000);
  });
});

describe('seat map prices', () => {
  const layout = { priceDisplayMode: 'all_in', allInPriceMinorByPrice: { '2500': 2703 } };
  it('US reads the table keyed by the face price', () => {
    expect(seatPriceMinor(2500, layout)).toBe(2703);
  });
  it('US missing entry means no number; face 0 stays 0', () => {
    expect(seatPriceMinor(4000, layout)).toBeNull();
    expect(seatPriceMinor(0, layout)).toBe(0);
    expect(
      seatPriceMinor(2500, { priceDisplayMode: 'all_in', allInPriceMinorByPrice: null }),
    ).toBeNull();
  });
  it('itemised or absent is the face price', () => {
    expect(
      seatPriceMinor(2500, { priceDisplayMode: 'itemised', allInPriceMinorByPrice: null }),
    ).toBe(2500);
    expect(seatPriceMinor(2500, {})).toBe(2500);
    expect(seatPriceMinor(2500, undefined)).toBe(2500);
  });
  it('selection total sums all-in prices, null when any is missing', () => {
    expect(seatSelectionDisplayTotal([2500, 2500], layout)).toBe(5406);
    expect(seatSelectionDisplayTotal([2500, 4000], layout)).toBeNull();
    expect(seatSelectionDisplayTotal([2500, 4000], {})).toBe(6500);
  });
});

/* ---------- backward compatibility with the API change ---------- */

const venue = { name: 'Hall', city: 'Austin', country: 'US', timezone: 'America/Chicago' };
const baseCard = {
  id: 'e1',
  title: 'Show',
  slug: 'show',
  category: 'MUSIC',
  venue,
  organizer: 'Org',
  nextSessionAt: '2027-01-01T00:00:00Z',
  currency: 'USD',
};
const baseShow = {
  sessionId: 's',
  eventId: 'e',
  eventSlug: 'e',
  startsAt: '2027-01-01T00:00:00Z',
  endsAt: '2027-01-01T02:00:00Z',
  venue: { id: 'v', name: 'V', city: 'Austin' },
  cinema: null,
  screen: null,
  format: null,
  language: 'EN',
  currency: 'USD',
  seatingType: 'RESERVED',
  availability: 'AVAILABLE',
  seatsAvailable: 10,
  seatsTotal: 100,
};
const ticket = {
  id: 't',
  name: 'GA',
  priceMinor: 2500,
  currency: 'USD',
  maxPerOrder: 6,
  available: 10,
};
const detail = (tt: object, extra: object = {}) => ({
  id: 'e',
  title: 'Show',
  slug: 'show',
  experienceType: 'EVENT',
  category: 'MUSIC',
  description: null,
  refundPolicy: null,
  feeMode: 'CUSTOMER_PAYS',
  venue: { id: 'v', name: 'V', city: 'Austin', address: null },
  organizer: { id: 'o', name: 'O' },
  sessions: [
    {
      id: 's',
      startsAt: '2027-01-01T00:00:00Z',
      endsAt: '2027-01-01T02:00:00Z',
      status: 'ON_SALE',
      ticketTypes: [tt],
    },
  ],
  ...extra,
});
const seatMap = (extra: object = {}) => ({
  view: 'seats',
  sessionId: 's',
  categories: [{ id: 'c', ticketTypeId: 't', name: 'GA', colorHex: null, priceMinor: 2500 }],
  sections: [],
  ...extra,
});

describe('NEW API response, RELEASED app schemas', () => {
  it('parse every new field without error', () => {
    expect(
      releasedCard.parse({
        ...baseCard,
        fromPriceMinor: null,
        priceDisplayMode: 'all_in',
        fromPriceIncludesFees: false,
        fromPriceWithheld: true,
      }),
    ).toBeTruthy();
    expect(
      releasedShow.parse({
        ...baseShow,
        fromPriceMinor: 2703,
        priceDisplayMode: 'all_in',
        fromPriceIncludesFees: true,
        fromPriceWithheld: false,
      }),
    ).toBeTruthy();
    expect(
      releasedDetail.parse(
        detail({ ...ticket, allInPriceMinor: 2703 }, { priceDisplayMode: 'all_in' }),
      ),
    ).toBeTruthy();
    expect(
      releasedSeatMap.parse(
        seatMap({ priceDisplayMode: 'all_in', allInPriceMinorByPrice: { '2500': 2703 } }),
      ),
    ).toBeTruthy();
  });
  it('and the released card shows no number for a withheld US card', () => {
    const card = releasedCard.parse({
      ...baseCard,
      fromPriceMinor: null,
      priceDisplayMode: 'all_in',
      fromPriceWithheld: true,
    });
    expect(releasedCardPrice(card.fromPriceMinor, usd)).toBeNull();
  });
  it('and the released app shows the (all-in) number the API sent as fromPriceMinor', () => {
    const card = releasedCard.parse({
      ...baseCard,
      fromPriceMinor: 2703,
      priceDisplayMode: 'all_in',
      fromPriceIncludesFees: true,
    });
    expect(releasedCardPrice(card.fromPriceMinor, usd)).toBe('$27.03');
  });
});

describe('OLD API response, NEW app schemas', () => {
  it('a card without the new fields displays exactly as before', () => {
    for (const minor of [null, 0, 49900]) {
      const card = eventSummarySchema.parse({ ...baseCard, fromPriceMinor: minor });
      expect(listingPriceText(card, usd)).toBe(
        minor == null ? null : minor === 0 ? 'Free' : `From ${usd(minor)}`,
      );
      expect(releasedCardPrice(card.fromPriceMinor, usd)).toBe(
        minor == null ? null : minor === 0 ? 'Free' : usd(minor),
      );
    }
  });
  it('a showtime without the new fields shows the face figure', () => {
    const show = publicShowSchema.parse({ ...baseShow, fromPriceMinor: 2500 });
    expect(listingPrice(show)).toEqual({ kind: 'from', minor: 2500, includesFees: false });
  });
  it('ticket types and the event screen show the face price, itemised', () => {
    const ev = eventDetailSchema.parse(detail(ticket));
    const tt = ev.sessions[0].ticketTypes[0];
    expect(ev.priceDisplayMode).toBeUndefined();
    const p = ticketPrice(tt, ev.priceDisplayMode);
    expect(p).toMatchObject({ kind: 'amount', minor: 2500 });
    expect(releasedTicketPrice(tt.priceMinor, usd)).toBe('$25.00');
    expect(fromTicketMinor([tt], ev.priceDisplayMode)).toBe(2500);
    expect(preQuoteTotalMinor([{ ...tt, quantity: 2 }], ev.priceDisplayMode)).toBe(5000);
  });
  it('a seat map without the new fields shows face prices', () => {
    const map = seatMapSchema.parse(seatMap());
    expect(seatPriceMinor(map.categories[0].priceMinor, map)).toBe(2500);
  });
  it('the new schemas also accept the new fields, including explicit nulls', () => {
    expect(
      eventSummarySchema.parse({
        ...baseCard,
        fromPriceMinor: null,
        priceDisplayMode: 'all_in',
        fromPriceWithheld: true,
        fromPriceIncludesFees: null,
      }).fromPriceWithheld,
    ).toBe(true);
    expect(
      seatMapSchema.parse(seatMap({ priceDisplayMode: 'all_in', allInPriceMinorByPrice: null }))
        .allInPriceMinorByPrice,
    ).toBeNull();
    expect(
      eventDetailSchema.parse(detail({ ...ticket, allInPriceMinor: null })).sessions[0]
        .ticketTypes[0].allInPriceMinor,
    ).toBeNull();
  });
});

describe('bookingBarTotal', () => {
  it('shows the server quote for the whole cart, not N x the one-ticket all-in price', () => {
    // QA 2026-12-16: 2 x $13.69 all-in = $27.38 shown, the checkout charged $26.05.
    expect(
      bookingBarTotal({ quotedTotalMinor: 2605, fallbackTotalMinor: 2738, mode: 'all_in' }),
    ).toEqual({ minor: 2605, note: 'fees and taxes included' });
  });

  it('uses the all-in stand-in while the quote loads, labelled as fees included', () => {
    expect(
      bookingBarTotal({ quotedTotalMinor: null, fallbackTotalMinor: 2738, mode: 'all_in' }),
    ).toEqual({ minor: 2738, note: 'fees included' });
  });

  it('an itemised market says "before fees" until the quote arrives, then the real total', () => {
    expect(
      bookingBarTotal({ quotedTotalMinor: null, fallbackTotalMinor: 798, mode: 'itemised' }),
    ).toEqual({ minor: 798, note: 'before fees' });
    expect(
      bookingBarTotal({ quotedTotalMinor: 82754, fallbackTotalMinor: 79800, mode: 'itemised' }),
    ).toEqual({ minor: 82754, note: 'fees and taxes included' });
  });
});
