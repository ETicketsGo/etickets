import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { VENUE_MAP_LABELS_EN, VenueMap } from './venue-map';
import type { VenueLandmark, VenueSectionSummary } from './api';

/*
  The venue map must show WHERE each price is. Every block used to be one dark grey, so Premium,
  Standard and VIP areas looked the same and their names were dark on dark. What must hold: each
  block in its category's colour with readable text, availability as a second cue that does not
  replace the colour, a key naming the categories, and the chosen block standing out.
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

const render = (sections: VenueSectionSummary[], activeSectionId?: string | null) =>
  renderToStaticMarkup(
    <VenueMap
      focal={{ kind: 'STAGE_END', label: 'STAGE', shape: null }}
      sections={sections}
      onSelect={() => undefined}
      formatPrice={(m) => `$${(m / 100).toFixed(2)}`}
      activeSectionId={activeSectionId}
    />,
  );

describe('VenueMap block colours', () => {
  it('fills each block with its category colour and names the categories in the key', () => {
    const html = render([
      block({}),
      block({ id: 'b', name: 'Rear 1', colorHex: '#FDE68A', categoryName: 'Standard' }),
    ]);
    expect(html).toContain('fill="#c3753a"');
    expect(html).toContain('fill="#fdeba1"');
    expect(html).toMatch(/Premium[\s\S]*Standard/);
  });

  it('picks the text colour that reads on each softened category colour', () => {
    const html = render([
      block({}),
      block({ id: 'b', name: 'Rear 1', colorHex: '#FDE68A', categoryName: 'Standard' }),
    ]);
    expect(html).toMatch(/fill="#000000"[^>]*>Front 1</);
    expect(html).toMatch(/fill="#000000"[^>]*>Rear 1</);
  });

  it('keeps the colour of an almost-full block, striped, and says so in words', () => {
    const html = render([block({ availableCount: 2 })]);
    expect(html).toContain('fill="#c3753a"');
    expect(html).toMatch(/url\(#[^)]*-few-dark\)/);
    expect(html).toContain('Almost full');
  });

  it('greys a sold-out block and says so', () => {
    const html = render([block({ availableCount: 0 })]);
    expect(html).not.toContain('fill="#c3753a"');
    expect(html).toContain('Sold out');
  });

  it('makes the chosen block obvious: a thick outline, drawn last, the others stepped back', () => {
    const html = render(
      [block({}), block({ id: 'b', name: 'Rear 1', colorHex: '#0891B2', categoryName: 'Std' })],
      'a',
    );
    // Drawn last, so its outline is on top of its neighbours'.
    expect(html).toMatch(/data-block="Rear 1" data-dimmed="true"[\s\S]*data-block="Front 1"/);
    expect(html).toMatch(/stroke-width="8"[^>]*stroke-text-primary/);
    // Only the fill of the others steps back; their names stay at full strength.
    expect(html).toMatch(/fill-opacity="0.4"/);
    expect(html).not.toMatch(/<g[^>]*opacity=/);
  });
});

describe('VenueMap on a phone', () => {
  it('frames the venue rather than the whole canvas, and offers zoom buttons', () => {
    const html = render([block({})]);
    // The one block spans 0..100; the frame is a margin around it (at least a third of the
    // canvas), not 0 0 1000 1000.
    expect(html).not.toContain('viewBox="0 0 1000 1000"');
    expect(html).toContain('aria-label="Enlarge the map"');
    expect(html).toContain('aria-label="Make the map smaller"');
    expect(html).toContain('aria-label="Show the whole map"');
  });

  it('speaks the words it is given, so a French buyer does not meet an English map', () => {
    const html = renderToStaticMarkup(
      <VenueMap
        focal={{ kind: 'STAGE_END', label: 'STAGE', shape: null }}
        sections={[block({ availableCount: 0 })]}
        onSelect={() => undefined}
        formatPrice={(m) => `${m / 100} $`}
        labels={{
          ...VENUE_MAP_LABELS_EN,
          zoomIn: 'Agrandir',
          soldOut: 'Complet',
          describe: ({ name }) => `${name}, complet`,
        }}
      />,
    );
    expect(html).toContain('aria-label="Agrandir"');
    expect(html).toContain('Complet');
    expect(html).toContain('aria-label="Front 1, complet"');
    expect(html).not.toContain('Sold out');
  });

  it('lets the editor move blocks, and only the editor', () => {
    const editor = renderToStaticMarkup(
      <VenueMap
        focal={{ kind: 'STAGE_END', label: 'STAGE', shape: null }}
        sections={[block({})]}
        onSelect={() => undefined}
        formatPrice={(m) => `$${m}`}
        frame="canvas"
        onMoveBlock={() => undefined}
      />,
    );
    expect(editor).toContain('viewBox="0 0 1000 1000"');
    expect(editor).toMatch(/data-section-id="a"[^>]*touch-action:none/);
    expect(editor).toContain('Drag a block to move it');
    const buyer = render([block({})]);
    expect(buyer).not.toMatch(/data-section-id="a"[^>]*touch-action:none/);
  });

  it('says "Not available" on a block the organizer closed', () => {
    const html = render([block({ state: 'CLOSED' })]);
    expect(html).toContain('Not available');
    expect(html).toContain('aria-label="Front 1, not available"');
  });
});

describe('VenueMap landmarks', () => {
  const entrance = {
    kind: 'ENTRANCE' as const,
    label: 'Main entrance',
    shape: [
      [400, 900],
      [600, 900],
      [600, 960],
      [400, 960],
    ] as [number, number][],
    labelX: 500,
    labelY: 930,
  };
  const withLandmarks = (landmarks: VenueLandmark[]) =>
    renderToStaticMarkup(
      <VenueMap
        focal={{ kind: 'STAGE_END', label: 'STAGE', shape: null }}
        sections={[block({})]}
        landmarks={landmarks}
        onSelect={() => undefined}
        formatPrice={(m) => `$${(m / 100).toFixed(2)}`}
      />,
    );

  it('draws a landmark under the blocks, named, and never as a button', () => {
    const html = withLandmarks([entrance]);
    expect(html).toContain('data-landmark="ENTRANCE"');
    expect(html).toContain('Main entrance');
    expect(html.indexOf('data-landmark="ENTRANCE"')).toBeLessThan(html.indexOf('data-block='));
    const landmarkPart = html.slice(html.indexOf('venue-landmarks'), html.indexOf('data-block='));
    expect(landmarkPart).not.toContain('role="button"');
  });

  it('lists only the kinds that are on the plan in the key', () => {
    const html = withLandmarks([entrance, { ...entrance, kind: 'EXIT' as const, label: 'Exit A' }]);
    expect(html).toContain('data-landmark-key="ENTRANCE"');
    expect(html).toContain('data-landmark-key="EXIT"');
    expect(html).not.toContain('data-landmark-key="BAR"');
  });

  it('draws nothing extra for a plan with no landmarks', () => {
    const html = withLandmarks([]);
    expect(html).not.toContain('venue-landmarks');
    expect(html).not.toContain('data-landmark-key');
  });
});
