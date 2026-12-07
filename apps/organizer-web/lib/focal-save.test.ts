import { describe, expect, it } from 'vitest';
import { focalPointChanged } from './focal-save';

describe('focalPointChanged', () => {
  it('is false for the saved point', () => {
    expect(focalPointChanged({ x: 0.482, y: 0.251 }, { x: 0.482, y: 0.251 })).toBe(false);
  });
  it('is false for a sub-thousandth difference, which the API rounds away', () => {
    expect(focalPointChanged({ x: 0.5, y: 0.5 }, { x: 0.50004, y: 0.49996 })).toBe(false);
  });
  it('is true for a real move', () => {
    expect(focalPointChanged({ x: 0.5, y: 0.5 }, { x: 0.487, y: 0.251 })).toBe(true);
  });
  it('treats a point off the picture as its nearest edge, as the API does', () => {
    expect(focalPointChanged({ x: 1, y: 0 }, { x: 1.2, y: -0.1 })).toBe(false);
  });
});
