import { seatMapResponseSchema, seatMapSchema, type SeatMap, type Seat } from '../schema';
import { toBookingItems } from '../api';
import {
  applySeatTap,
  bookingItemsFromSelection,
  describeSection,
  MAX_SEATS_PER_BOOKING,
  rememberSeats,
  seatDisplayName,
  seatPickable,
  sectionPickable,
  sectionsOfSelection,
  selectionDisplayTotal,
  selectionNames,
  ticketCountApplies,
  wholeUnitOpen,
} from '../selection';

/**
 * Shapes taken from QA (session cmxn25ijj0kj95zzgmn7bxknt, "seating review phase 2", a
 * SECTIONED theatre with rows, side boxes sold whole and tables), shrunk to a few seats.
 */
const CATEGORIES = [
  {
    id: 'cat_std',
    ticketTypeId: 'tt_std',
    name: 'Standard',
    colorHex: '#2563EB',
    priceMinor: 60000,
  },
  { id: 'cat_box', ticketTypeId: 'tt_box', name: 'Box', colorHex: '#7C3AED', priceMinor: 90000 },
  // Two categories sold by one ticket type: the website still sends one line per category.
  {
    id: 'cat_std2',
    ticketTypeId: 'tt_std',
    name: 'Standard rear',
    colorHex: null,
    priceMinor: 60000,
  },
];

const seat = (id: string, colIndex: number, categoryId: string, extra: Partial<Seat> = {}) => ({
  id,
  label: String(colIndex + 1),
  colIndex,
  categoryId,
  status: 'AVAILABLE',
  kind: 'SEAT',
  ...extra,
});

function orchestra(): SeatMap {
  return seatMapSchema.parse({
    view: 'seats',
    sessionId: 'sess',
    categories: CATEGORIES,
    sections: [
      {
        id: 'sec_orch',
        name: 'Orchestra',
        arrangement: 'ROWS',
        soldWhole: false,
        rows: [
          {
            label: 'A',
            seats: [
              seat('a1', 0, 'cat_std'),
              seat('a2', 1, 'cat_std'),
              seat('gap', 2, 'cat_std', { kind: 'GAP' }),
              seat('a4', 3, 'cat_std2'),
            ],
          },
        ],
      },
    ],
  });
}

function boxes(status: string = 'AVAILABLE'): SeatMap {
  return seatMapSchema.parse({
    view: 'seats',
    sessionId: 'sess',
    categories: CATEGORIES,
    priceDisplayMode: 'itemised',
    sections: [
      {
        id: 'sec_box',
        name: 'Side boxes',
        arrangement: 'BOXES',
        soldWhole: true,
        rows: [
          {
            label: 'Box 1',
            seats: [
              seat('b1', 0, 'cat_box'),
              seat('b2', 1, 'cat_box', { status }),
              seat('b3', 2, 'cat_box'),
            ],
          },
        ],
      },
    ],
  });
}

describe('the venue overview of a sectioned venue', () => {
  const overview = {
    view: 'overview',
    sessionId: 'sess',
    seatMapId: 'map',
    layoutKind: 'SECTIONED',
    focal: { kind: 'STAGE_END', label: 'STAGE', shape: null },
    landmarks: [],
    categories: CATEGORIES,
    country: 'IN',
    priceDisplayMode: 'itemised',
    allInPriceMinorByPrice: null,
    sections: [
      {
        id: 'sec_orch',
        kind: 'SECTION',
        name: 'Orchestra',
        shape: [[0, 0]],
        availableCount: 70,
        totalCount: 80,
        state: 'ON_SALE',
        priceMinorFrom: 60000,
        priceMinorTo: 60000,
      },
      { id: 'sec_pit', kind: 'ZONE', name: 'Pit', availableCount: 50, totalCount: 100 },
      { id: 'sec_bal', kind: 'SECTION', name: 'Balcony', availableCount: 0, totalCount: 40 },
      { id: 'sec_shut', kind: 'SECTION', name: 'Gallery', availableCount: 10, state: 'CLOSED' },
    ],
  };

  it('parses as an overview, not as seats', () => {
    const parsed = seatMapResponseSchema.parse(overview);
    expect(parsed.view).toBe('overview');
  });

  it('lets the buyer open a block with seats left, never a standing zone or a closed block', () => {
    const parsed = seatMapResponseSchema.parse(overview);
    if (parsed.view !== 'overview') throw new Error('expected overview');
    expect(parsed.sections.map(sectionPickable)).toEqual([true, false, false, false]);
  });

  it('describes each block in the website words', () => {
    const parsed = seatMapResponseSchema.parse(overview);
    if (parsed.view !== 'overview') throw new Error('expected overview');
    const [orch, pit, bal, shut] = parsed.sections;
    const rs = (m: number) => `Rs ${m / 100}`;
    // One price in the block: no "from".
    expect(describeSection(orch, rs)).toBe('Orchestra, 70 of 80 seats available, Rs 600');
    // Dearer seats too: "from" the lowest, as web-kit's venue map says it.
    expect(describeSection({ ...orch, priceMinorTo: 90000 }, rs)).toBe(
      'Orchestra, 70 of 80 seats available, from Rs 600',
    );
    expect(describeSection(pit, rs)).toBe('Pit, 50 of 100 places available');
    expect(describeSection(bal, rs)).toBe('Balcony, sold out');
    expect(describeSection(shut, rs)).toBe('Gallery, not available');
  });

  it('never says "from Price shown at checkout" when an all-in price is missing', () => {
    const parsed = seatMapResponseSchema.parse(overview);
    if (parsed.view !== 'overview') throw new Error('expected overview');
    const line = describeSection({ ...parsed.sections[0], priceMinorTo: 90000 }, () => null);
    expect(line).toBe('Orchestra, 70 of 80 seats available, Price shown at checkout');
    expect(line).not.toContain('from');
  });
});

describe('the ticket count (the website quick pick)', () => {
  const row = seatMapSchema.parse({
    view: 'seats',
    sessionId: 's',
    categories: CATEGORIES,
    sections: [
      {
        name: 'Stalls',
        rows: [
          {
            label: 'C',
            seats: [
              seat('c1', 0, 'cat_std'),
              seat('c2', 1, 'cat_std'),
              seat('c3', 2, 'cat_std'),
              seat('c4', 3, 'cat_std', { status: 'SOLD' }),
              seat('c5', 4, 'cat_std'),
              seat('c6', 5, 'cat_std', { kind: 'WHEELCHAIR' }),
            ],
          },
        ],
      },
    ],
  }).sections[0].rows[0].seats;

  it('picks that many seats side by side from the tapped seat, right then left', () => {
    expect(applySeatTap({ selected: [], row, seatId: 'c2', quantity: 2 }).selected).toEqual([
      'c2',
      'c3',
    ]);
    expect(applySeatTap({ selected: [], row, seatId: 'c3', quantity: 3 }).selected).toEqual([
      'c1',
      'c2',
      'c3',
    ]);
  });

  it('stops at a taken seat and never runs onto a wheelchair space', () => {
    expect(applySeatTap({ selected: [], row, seatId: 'c5', quantity: 2 }).selected).toEqual(['c5']);
  });

  it('places the whole group again once the count is met, and tops up a short group', () => {
    expect(
      applySeatTap({ selected: ['c1', 'c2'], row, seatId: 'c5', quantity: 2 }).selected,
    ).toEqual(['c5']);
    expect(applySeatTap({ selected: ['c5'], row, seatId: 'c1', quantity: 2 }).selected).toEqual([
      'c5',
      'c1',
    ]);
  });

  it('is offered unless every block on screen sells whole units', () => {
    expect(ticketCountApplies(orchestra().sections)).toBe(true);
    expect(ticketCountApplies(boxes().sections)).toBe(false);
  });
});

describe('picking seats', () => {
  const map = orchestra();
  const row = map.sections[0].rows[0].seats;

  it('toggles one seat at a time', () => {
    const one = applySeatTap({ selected: [], row, seatId: 'a1' });
    expect(one).toEqual({ selected: ['a1'], limitReached: false });
    expect(applySeatTap({ selected: ['a1'], row, seatId: 'a1' }).selected).toEqual([]);
  });

  it('ignores a gap and a seat that is not available', () => {
    expect(applySeatTap({ selected: [], row, seatId: 'gap' }).selected).toEqual([]);
    const sold = [{ ...row[0], status: 'SOLD' }];
    expect(applySeatTap({ selected: [], row: sold, seatId: 'a1' }).selected).toEqual([]);
  });

  it('stops at the limit and says so', () => {
    const full = Array.from({ length: MAX_SEATS_PER_BOOKING }, (_, i) => `x${i}`);
    expect(applySeatTap({ selected: full, row, seatId: 'a1' })).toEqual({
      selected: full,
      limitReached: true,
    });
    expect(applySeatTap({ selected: ['x'], row, seatId: 'a1', max: 1 }).limitReached).toBe(true);
  });

  it('takes a box whole, and lets it go whole', () => {
    const box = boxes().sections[0].rows[0].seats;
    const taken = applySeatTap({ selected: [], row: box, seatId: 'b2', soldWhole: true });
    expect(taken.selected).toEqual(['b1', 'b2', 'b3']);
    const released = applySeatTap({
      selected: taken.selected,
      row: box,
      seatId: 'b3',
      soldWhole: true,
    });
    expect(released.selected).toEqual([]);
  });

  it('never takes part of a box, and refuses a box past the limit', () => {
    const partSold = boxes('SOLD').sections[0].rows[0];
    expect(wholeUnitOpen(partSold.seats)).toBe(false);
    expect(
      applySeatTap({ selected: [], row: partSold.seats, seatId: 'b1', soldWhole: true }).selected,
    ).toEqual([]);
    const box = boxes().sections[0].rows[0].seats;
    expect(
      applySeatTap({ selected: ['x'], row: box, seatId: 'b1', soldWhole: true, max: 3 }),
    ).toEqual({ selected: ['x'], limitReached: true });
  });

  it('only offers a seat that can be sold', () => {
    const r = map.sections[0].rows[0];
    const cat = map.categories[0];
    expect(seatPickable(r.seats[0], r, false, cat)).toBe(true);
    expect(seatPickable(r.seats[2], r, false, cat)).toBe(false); // the gap
    expect(seatPickable(r.seats[0], r, false, { ...cat, ticketTypeId: null })).toBe(false);
    const held = boxes('HELD').sections[0].rows[0];
    expect(seatPickable(held.seats[0], held, true, map.categories[1])).toBe(false);
  });
});

describe('a selection across blocks of a large venue', () => {
  const known = rememberSeats(
    rememberSeats(new Map(), orchestra(), 'sec_orch'),
    boxes(),
    'sec_box',
  );

  it('keeps seats chosen in one block when another is opened', () => {
    expect(known.get('a1')).toMatchObject({ sectionName: 'Orchestra', sectionId: 'sec_orch' });
    expect(known.get('b1')).toMatchObject({ sectionName: 'Side boxes', unit: 'Box 1' });
    expect(known.has('gap')).toBe(false);
    expect(sectionsOfSelection(['a1', 'b1', 'b2'], known)).toEqual(['sec_orch', 'sec_box']);
  });

  it('sends one line per seat category, in the order chosen, with quantity = seatIds', () => {
    const items = bookingItemsFromSelection(['a4', 'b1', 'b2', 'b3', 'a1'], known, CATEGORIES);
    expect(items).toEqual([
      { ticketTypeId: 'tt_std', quantity: 1, seatIds: ['a4'] },
      { ticketTypeId: 'tt_box', quantity: 3, seatIds: ['b1', 'b2', 'b3'] },
      { ticketTypeId: 'tt_std', quantity: 1, seatIds: ['a1'] },
    ]);
  });

  it('drops a seat with no ticket type, and a seat it has never seen', () => {
    const cats = CATEGORIES.map((c) => (c.id === 'cat_box' ? { ...c, ticketTypeId: null } : c));
    expect(bookingItemsFromSelection(['b1', 'zzz', 'a1'], known, cats)).toEqual([
      { ticketTypeId: 'tt_std', quantity: 1, seatIds: ['a1'] },
    ]);
  });

  it('builds the same lines from a single cinema map', () => {
    expect(toBookingItems(orchestra(), ['a1', 'a2'])).toEqual([
      { ticketTypeId: 'tt_std', quantity: 2, seatIds: ['a1', 'a2'] },
    ]);
  });

  it('names the seats as the basket does: a box once, ordinary seats sorted', () => {
    expect(selectionNames(['a2', 'b1', 'b2', 'b3', 'a1'], known)).toEqual([
      'Box 1, 3 seats, sold together',
      'A1',
      'A2',
    ]);
    expect(
      seatDisplayName(
        { soldWhole: true, arrangement: 'BOXES' },
        { label: 'Box 1' },
        {
          label: '2',
        },
      ),
    ).toBe('Box 1, seat 2');
    expect(seatDisplayName({ soldWhole: false }, { label: 'A' }, { label: '12' })).toBe('A12');
  });
});

describe('the price shown for chosen seats (#785)', () => {
  const known = rememberSeats(new Map(), orchestra(), 'sec_orch');

  it('is the face total where prices are itemised', () => {
    expect(
      selectionDisplayTotal(['a1', 'a2'], known, CATEGORIES, { priceDisplayMode: 'itemised' }),
    ).toBe(120000);
  });

  it('is the all-in total in an all-in market', () => {
    expect(
      selectionDisplayTotal(['a1', 'a2'], known, CATEGORIES, {
        priceDisplayMode: 'all_in',
        allInPriceMinorByPrice: { '60000': 64500 },
      }),
    ).toBe(129000);
  });

  it('shows no number rather than one lower than the charge when an all-in price is missing', () => {
    expect(
      selectionDisplayTotal(['a1'], known, CATEGORIES, {
        priceDisplayMode: 'all_in',
        allInPriceMinorByPrice: {},
      }),
    ).toBeNull();
  });
});
