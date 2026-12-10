import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { BuyerSeatMap, arrowOnTurnedPlan } from './buyer-seat-map';
import type { SeatLayout } from './api';

/*
  The buyer may turn the seat plan a quarter turn at a time. It is drawn by placing every seat at
  its turned position, so the seats stay the same upright buttons: same ids, same names, same tap.
*/
type Section = SeatLayout['sections'][number];

const seats = (row: string, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `${row}-${i + 1}`,
    label: `${i + 1}`,
    colIndex: i + 1,
    categoryId: 'c1',
    kind: 'SEAT' as const,
    status: 'AVAILABLE' as const,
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

const render = (sections: Section[], initialTurns = 0) =>
  renderToStaticMarkup(
    <BuyerSeatMap
      layout={{
        view: 'seats',
        sessionId: 'x',
        seatMapId: 'm',
        country: 'US',
        categories: [
          { id: 'c1', ticketTypeId: 't', name: 'Std', colorHex: '#999999', priceMinor: 5000 },
        ],
        focal: { kind: 'STAGE_END', label: 'STAGE', shape: null },
        layoutKind: 'SECTIONED',
        sections,
      }}
      selected={new Set()}
      stranded={new Set()}
      onTap={() => undefined}
      formatMinor={(m) => `$${(m / 100).toFixed(2)}`}
      seatStatusLabel={(s) => s.toLowerCase()}
      kindLabel={() => null}
      initialTurns={initialTurns}
    />,
  );

const boxes = () =>
  section({
    arrangement: 'BOXES',
    soldWhole: true,
    rows: [
      { label: 'Box 1', seats: seats('X1', 4) },
      { label: 'Box 2', seats: seats('X2', 6) },
    ],
  });
const names = (html: string) =>
  [...html.matchAll(/<button[^>]*aria-label="(Seat[^"]*)"/g)].map((m) => m[1]).sort();
const turnedText = /<text[^>]*\stransform=/;

describe('BuyerSeatMap turned', () => {
  it('offers a rotate button, and starts upright', () => {
    const html = render([boxes()]);
    expect(html).toContain('data-testid="seat-map-rotate"');
    expect(html).toContain('aria-label="Rotate the plan a quarter turn"');
    expect(html).toContain('data-turns="0"');
  });

  it('has the very same seats after a turn: same buttons, same names', () => {
    const upright = names(render([boxes()]));
    for (const turns of [1, 2, 3]) {
      const html = render([boxes()], turns);
      expect(names(html)).toEqual(upright);
      expect(html).toContain(`data-turns="${turns}"`);
      expect(html.match(/data-unit=/g)).toHaveLength(2);
    }
  });

  it('keeps names upright: no label is itself rotated', () => {
    const html = render([boxes()], 1);
    expect(html).not.toMatch(turnedText);
    expect(html).toContain('data-unit="Box 2"');
  });

  it('draws a plain block from the shared geometry once turned, so its rows can turn too', () => {
    const plain = section({ rows: [{ label: 'A', seats: seats('A', 8) }] });
    expect(render([plain])).not.toContain('data-testid="shaped-block"');
    const html = render([plain], 1);
    expect(html).toContain('data-testid="shaped-block"');
    expect(names(html)).toHaveLength(8);
    expect(html.match(/>A<\/text>/g)).toHaveLength(1);
  });

  it('stands the seats of a quarter-turned row one above another', () => {
    const plain = section({ rows: [{ label: 'A', seats: seats('A', 3) }] });
    const html = render([plain], 1);
    const tops = [...html.matchAll(/;top:([\d.]+)px/g)].map((m) => Number(m[1]));
    expect(new Set(tops).size).toBe(3);
  });

  it('arrow keys follow the turned plan', () => {
    expect(arrowOnTurnedPlan('right', 0)).toBe('right');
    expect(arrowOnTurnedPlan('right', 1)).toBe('up');
    expect(arrowOnTurnedPlan('down', 1)).toBe('right');
    expect(arrowOnTurnedPlan('left', 2)).toBe('right');
    expect(arrowOnTurnedPlan('up', 3)).toBe('right');
    expect(arrowOnTurnedPlan('up', 4)).toBe('up');
  });
});

describe('the stage marker on a turned seat plan', () => {
  it('points to the side the stage is on, and draws the top bar only unturned', () => {
    const block = section({ rows: [{ label: 'A', offsetHalf: 0, seats: seats('A', 4) }] });
    expect(render([block], 0)).toContain('data-stage-side="top"');
    expect(render([block], 1)).toContain('data-stage-side="right"');
    expect(render([block], 2)).toContain('data-stage-side="bottom"');
    expect(render([block], 3)).toContain('data-stage-side="left"');
  });
});
