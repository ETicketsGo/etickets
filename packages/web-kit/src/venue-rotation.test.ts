import { describe, expect, it } from 'vitest';
import type { VenueLandmark, VenueSectionSummary } from './api';
import { fitLandmarkLabel } from './venue-landmarks';
import { rotatePoint, rotateVenue } from './venue-rotation';

const rect = (x1: number, y1: number, x2: number, y2: number): [number, number][] => [
  [x1, y1],
  [x2, y1],
  [x2, y2],
  [x1, y2],
];
const section = (id: string, shape: [number, number][], label: [number, number]) =>
  ({
    id,
    name: id,
    shape,
    labelX: label[0],
    labelY: label[1],
    tier: null,
    rotationDeg: 0,
    availableCount: 1,
    totalCount: 1,
    priceMinorFrom: 100,
    priceMinorTo: 100,
  }) as VenueSectionSummary;
const venue = {
  focal: { kind: 'STAGE_END' as const, label: 'STAGE', shape: rect(300, 60, 700, 140) },
  sections: [
    section('left', rect(30, 230, 180, 640), [105, 435]),
    section('mid', rect(200, 230, 800, 430), [500, 330]),
  ],
  landmarks: [
    {
      kind: 'WALKWAY',
      label: 'Walkway',
      shape: rect(200, 650, 800, 720),
      labelX: 500,
      labelY: 685,
    },
  ] as VenueLandmark[],
};
const inPolygon = (p: [number, number], shape: [number, number][]) => {
  const xs = shape.map((q) => q[0]);
  const ys = shape.map((q) => q[1]);
  return (
    p[0] >= Math.min(...xs) &&
    p[0] <= Math.max(...xs) &&
    p[1] >= Math.min(...ys) &&
    p[1] <= Math.max(...ys)
  );
};

describe('rotating the venue plan', () => {
  it('turns a point about the middle of the canvas, clockwise', () => {
    expect(rotatePoint([1000, 500], 1)).toEqual([500, 1000]);
    expect(rotatePoint([500, 0], 1)).toEqual([1000, 500]);
    expect(rotatePoint([100, 200], 2)).toEqual([900, 800]);
    expect(rotatePoint([100, 200], 4)).toEqual([100, 200]);
    expect(rotatePoint([100, 200], 3)).toEqual(rotatePoint([100, 200], -1));
  });

  it('gives back the very same plan for no turn', () => {
    expect(rotateVenue(venue, 0)).toBe(venue);
    expect(rotateVenue(venue, 4)).toBe(venue);
  });

  it('keeps every block, its id and its name; the block on the left is on top after a quarter turn', () => {
    const r = rotateVenue(venue, 1);
    expect(r.sections.map((s) => s.id)).toEqual(['left', 'mid']);
    expect(r.sections.map((s) => s.name)).toEqual(['left', 'mid']);
    const top = r.sections[0].shape!.map((p) => p[1]);
    expect(Math.max(...top)).toBeLessThan(250);
  });

  it('writes each name where its block now is, so labels stay upright and inside their outline', () => {
    for (const turns of [1, 2, 3]) {
      const r = rotateVenue(venue, turns);
      r.sections.forEach((s) => expect(inPolygon([s.labelX!, s.labelY!], s.shape!)).toBe(true));
      r.landmarks!.forEach((l) => expect(inPolygon([l.labelX!, l.labelY!], l.shape)).toBe(true));
    }
  });

  it('turns the stage and the landmarks with the plan', () => {
    const r = rotateVenue(venue, 1);
    // The stage was along the top; a quarter turn clockwise puts it along the right.
    expect(Math.min(...r.focal.shape!.map((p) => p[0]))).toBeGreaterThan(850);
    expect(r.focal.label).toBe('STAGE');
    expect(r.landmarks![0].label).toBe('Walkway');
    expect(Math.max(...r.landmarks![0].shape.map((p) => p[0]))).toBeLessThanOrEqual(350);
  });

  it('leaves a block with no outline or label point alone', () => {
    const odd = {
      ...venue,
      sections: [
        { ...section('x', rect(0, 0, 1, 1), [0, 0]), shape: null, labelX: null, labelY: null },
      ],
    };
    const r = rotateVenue(odd, 1);
    expect(r.sections[0].shape).toBeNull();
    expect(r.sections[0].labelX).toBeNull();
  });
});

describe('fitting a landmark label', () => {
  const base = { icon: 14, gap: 4, fontMax: 11, fontMin: 9 };
  it('shows icon and name when both fit', () => {
    const f = fitLandmarkLabel({ ...base, label: 'Exit', w: 120, h: 40 });
    expect(f).toMatchObject({ showIcon: true, showText: true });
    expect(f.total).toBeLessThanOrEqual(120);
  });

  it('drops the icon, then shrinks the name, before it would spill out of a narrow outline', () => {
    const f = fitLandmarkLabel({ ...base, label: 'Walkway', w: 60, h: 40 });
    expect(f.showText).toBe(true);
    expect(f.showIcon).toBe(false);
    expect(f.total).toBeLessThanOrEqual(60);
    expect(f.font).toBeGreaterThanOrEqual(9);
  });

  it('writes only the icon, or nothing, when even the smallest name cannot fit', () => {
    expect(fitLandmarkLabel({ ...base, label: 'Walkway', w: 22, h: 40 })).toMatchObject({
      showText: false,
      showIcon: true,
    });
    expect(fitLandmarkLabel({ ...base, label: 'Walkway', w: 8, h: 8 })).toMatchObject({
      showText: false,
      showIcon: false,
    });
  });
});
