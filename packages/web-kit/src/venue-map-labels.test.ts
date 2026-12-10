import { describe, expect, it } from 'vitest';
import { fitLabel, shortName, textWidth, usableBox, type Pt } from './venue-map-labels';

const rect = (x: number, y: number, w: number, h: number): Pt[] => [
  [x, y],
  [x + w, y],
  [x + w, y + h],
  [x, y + h],
];
const centre = (p: Pt[]): Pt => [
  p.reduce((a, q) => a + q[0], 0) / p.length,
  p.reduce((a, q) => a + q[1], 0) / p.length,
];

function fit(poly: Pt[], name: string, second: string | null, minSize = 10) {
  return fitLabel({ poly, at: centre(poly), name, second, minSize });
}

describe('shortName', () => {
  it('numbered names keep initials and the number', () => {
    expect(shortName('North 1')).toBe('N1');
    expect(shortName('Lower Bowl 12')).toBe('LB12');
  });
  it('corner names keep the acronym', () => {
    expect(shortName('NW corner')).toBe('NW');
    expect(shortName('NE corner')).toBe('NE');
  });
  it('plain multi-word names take initials; single words stay', () => {
    expect(shortName('Lower Bowl A')).toBe('LBA');
    expect(shortName('Balcony')).toBe('Balcony');
  });
});

describe('fitLabel', () => {
  it('keeps the full name and price in a roomy block', () => {
    const r = fit(rect(0, 0, 260, 120), 'Lower Bowl', 'Rs 1,200');
    expect(r.lines.map((l) => l.text)).toEqual(['Lower Bowl', 'Rs 1,200']);
    expect(r.shortened).toBe(false);
  });

  it('never draws text wider than the block (long names)', () => {
    const poly = rect(0, 0, 120, 60);
    const r = fit(poly, 'Premium Club Level Terrace North', 'Rs 12,000');
    const box = usableBox(poly, ...centre(poly));
    for (const l of r.lines) expect(textWidth(l.text, l.size)).toBeLessThanOrEqual(box.w + 0.01);
  });

  it('shortens a name in a narrow block and keeps it inside', () => {
    const poly = rect(0, 0, 44, 90);
    const r = fit(poly, 'North 1', 'Rs 900');
    expect(r.lines[0].text).toBe('N1');
    const box = usableBox(poly, ...centre(poly));
    for (const l of r.lines) expect(textWidth(l.text, l.size)).toBeLessThanOrEqual(box.w + 0.01);
  });

  it('drops the price before it drops the name', () => {
    const r = fit(rect(0, 0, 70, 40), 'Row A', 'Rs 12,000,000');
    expect(r.lines.map((l) => l.role)).toEqual(['name']);
  });

  it('corner blocks use the acronym', () => {
    const r = fit(rect(0, 0, 40, 40), 'NW corner', 'Rs 500');
    expect(r.lines[0].text).toBe('NW');
    expect(r.shortened).toBe(true);
  });

  it('draws nothing when even the short name cannot be read', () => {
    expect(fit(rect(0, 0, 14, 14), 'North 1', 'Rs 900').lines).toEqual([]);
  });

  it('a bigger zoom (smaller minimum size) allows the full name', () => {
    const poly = rect(0, 0, 70, 50);
    expect(fit(poly, 'North 1', null, 14).shortened).toBe(true);
    expect(fit(poly, 'North 1', null, 6).shortened).toBe(false);
  });

  it('measures a rotated block by its chord, not its bounding box', () => {
    // A thin diamond: wide bounding box, but narrow where the label sits.
    const diamond: Pt[] = [
      [0, 50],
      [100, 0],
      [200, 50],
      [100, 100],
    ];
    const near: Pt[] = [
      [0, 0],
      [200, 0],
      [200, 100],
      [0, 100],
    ];
    const at: Pt = [20, 50];
    expect(usableBox(diamond, ...at).h).toBeLessThan(usableBox(near, ...at).h);
  });
});
