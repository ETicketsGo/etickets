import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { BuyerSeatMap } from './buyer-seat-map';
import type { SeatLayout } from './api';

/*
  The shaped blocks must still be real seat buttons: the right number of them, named, in a
  picture that labels each table and box. A unit with a seat taken cannot be chosen at all.
*/
type Section = SeatLayout['sections'][number];

const seats = (row: string, count: number, taken: number[] = []) =>
  Array.from({ length: count }, (_, i) => ({
    id: `${row}-${i + 1}`,
    label: `${i + 1}`,
    colIndex: i + 1,
    categoryId: 'c1',
    kind: 'SEAT' as const,
    status: taken.includes(i + 1) ? ('SOLD' as const) : ('AVAILABLE' as const),
  }));

const section = (over: Partial<Section>): Section => ({
  id: 's',
  name: 'Block',
  shape: null,
  tier: null,
  rotationDeg: 0,
  rows: [],
  ...over,
});

const layout = (sections: Section[]): SeatLayout => ({
  view: 'seats',
  sessionId: 'x',
  seatMapId: 'm',
  country: 'US',
  categories: [{ id: 'c1', ticketTypeId: 't', name: 'Std', colorHex: '#999999', priceMinor: 5000 }],
  focal: { kind: 'STAGE_END', label: 'STAGE', shape: null },
  layoutKind: 'SECTIONED',
  sections,
});

const render = (sections: Section[]) =>
  renderToStaticMarkup(
    <BuyerSeatMap
      layout={layout(sections)}
      selected={new Set()}
      stranded={new Set()}
      onTap={() => undefined}
      formatMinor={(m) => `$${(m / 100).toFixed(2)}`}
      seatStatusLabel={(s) => s.toLowerCase()}
      kindLabel={() => null}
    />,
  );

const buttons = (html: string) => (html.match(/<button[^>]*aria-pressed/g) ?? []).length;

describe('BuyerSeatMap shaped blocks', () => {
  it('keeps a plain block as it was: one button a seat, no picture layer', () => {
    const html = render([section({ rows: [{ label: 'A', seats: seats('A', 8) }] })]);
    expect(buttons(html)).toBe(8);
    expect(html).not.toContain('shaped-block');
  });

  it('shifts a staggered plain row by half a seat', () => {
    const html = render([
      section({
        rows: [
          { label: 'A', seats: seats('A', 4) },
          { label: 'B', seats: seats('B', 4), offsetHalf: 1 },
        ],
      }),
    ]);
    expect(html).toContain('padding-left');
    expect(html).not.toContain('shaped-block');
  });

  it('draws a curved block from the shared geometry, with every seat', () => {
    const html = render([
      section({
        curveDeg: 60,
        rows: [
          { label: 'A', seats: seats('A', 10) },
          { label: 'B', seats: seats('B', 12) },
        ],
      }),
    ]);
    expect(html).toContain('shaped-block');
    expect(buttons(html)).toBe(22);
    expect(html).toContain('position:absolute');
  });

  it('draws each table as a circle named from its row label', () => {
    const html = render([
      section({
        arrangement: 'TABLES',
        soldWhole: true,
        rows: [
          { label: '1', seats: seats('T1', 6) },
          { label: '2', seats: seats('T2', 6) },
          { label: '3', seats: seats('T3', 4) },
        ],
      }),
    ]);
    expect(buttons(html)).toBe(16);
    expect(html.match(/<circle/g)).toHaveLength(3);
    expect(html).toContain('data-unit="Table 3"');
    expect(html).toContain('Table 3, 4 seats, sold together');
  });

  it('draws each box as an outline with its name, and sells the seats together', () => {
    const html = render([
      section({
        arrangement: 'BOXES',
        soldWhole: true,
        rows: [
          { label: 'Box 1', seats: seats('X1', 4) },
          { label: 'Box 2', seats: seats('X2', 6) },
        ],
      }),
    ]);
    expect(buttons(html)).toBe(10);
    expect(html.match(/data-unit=/g)).toHaveLength(2);
    expect(html).toContain('<rect');
    expect(html).toContain('data-unit="Box 2"');
    expect(html).toContain('Box 2, 6 seats, sold together');
  });

  it('shows every seat of a box unavailable while one of its seats is in a checkout', () => {
    const html = render([
      section({
        arrangement: 'BOXES',
        soldWhole: true,
        rows: [
          {
            label: 'Box 1',
            seats: seats('X1', 4).map((x, i) => (i === 1 ? { ...x, status: 'HELD' as const } : x)),
          },
          { label: 'Box 2', seats: seats('X2', 4) },
        ],
      }),
    ]);
    // Box 1's four seats are disabled (one held, three cannot be had alone); Box 2 stays open.
    expect(
      (
        html.match(
          /<button[^>]*aria-pressed[^>]*disabled=""|<button[^>]*disabled=""[^>]*aria-pressed/g,
        ) ?? []
      ).length,
    ).toBe(4);
  });
});
