import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { VenueMap } from './venue-map';
import type { VenueSectionSummary } from './api';

/*
  The buyer may turn the venue plan a quarter turn at a time. Blocks keep their ids (a tap or key
  press opens the block it shows) and every name stays upright; the editor never turns.
*/
const block = (over: Partial<VenueSectionSummary>): VenueSectionSummary => ({
  id: 'a',
  kind: 'SECTION',
  name: 'Front 1',
  shape: [
    [0, 0],
    [100, 0],
    [100, 100],
    [0, 100],
  ],
  labelX: 50,
  labelY: 50,
  tier: null,
  rotationDeg: 0,
  availableCount: 50,
  totalCount: 50,
  priceMinorFrom: 7500,
  priceMinorTo: 7500,
  colorHex: '#B45309',
  categoryName: 'Premium',
  ...over,
});

const shaped = (turns: number) =>
  renderToStaticMarkup(
    <VenueMap
      focal={{ kind: 'STAGE_END', label: 'STAGE', shape: null }}
      sections={[
        block({
          id: 'left',
          name: 'Left',
          shape: [
            [30, 230],
            [180, 230],
            [180, 640],
            [30, 640],
          ],
          labelX: 105,
          labelY: 435,
        }),
        block({
          id: 'mid',
          name: 'Middle',
          shape: [
            [200, 230],
            [800, 230],
            [800, 430],
            [200, 430],
          ],
          labelX: 500,
          labelY: 330,
        }),
      ]}
      onSelect={() => undefined}
      formatPrice={(m) => `$${(m / 100).toFixed(2)}`}
      initialTurns={turns}
    />,
  );
const ids = (html: string) => [...html.matchAll(/data-section-id="([^"]*)"/g)].map((m) => m[1]);
const turnedText = /<text[^>]*\stransform=/;

describe('VenueMap turned', () => {
  it('has a rotate control with a name', () => {
    const html = shaped(0);
    expect(html).toContain('data-testid="venue-map-rotate"');
    expect(html).toContain('aria-label="Rotate the map a quarter turn"');
  });

  it('turns the blocks but hands out the same ids, so a tap still opens the block it shows', () => {
    const upright = shaped(0);
    const turned = shaped(1);
    expect(ids(turned)).toEqual(ids(upright));
    expect(turned).toContain('data-turns="1"');
    expect(turned).not.toBe(upright);
  });

  it('writes every name upright: no text carries a rotation', () => {
    expect(shaped(1)).not.toMatch(turnedText);
    expect(shaped(3)).toContain('>Left<');
  });

  it('shows no rotate control while blocks are moved (the editor keeps its orientation)', () => {
    const editing = renderToStaticMarkup(
      <VenueMap
        focal={{ kind: 'STAGE_END', label: 'STAGE', shape: null }}
        sections={[block({})]}
        onSelect={() => undefined}
        formatPrice={() => ''}
        onMoveBlock={() => undefined}
        initialTurns={1}
      />,
    );
    expect(editing).not.toContain('venue-map-rotate');
    expect(editing).toContain('data-turns="0"');
  });
});
