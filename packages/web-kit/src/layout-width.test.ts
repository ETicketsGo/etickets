import { describe, expect, it } from 'vitest';
import { toLayoutWidth } from './layout-width';

describe('toLayoutWidth', () => {
  it('is the window width at the usual 16px text size', () => {
    expect(toLayoutWidth(1280, 16)).toBe(1280);
  });

  it('halves at 200% text, so a 1280px window takes the layout below md (48em = 1536px)', () => {
    expect(toLayoutWidth(1280, 32)).toBe(640);
    expect(toLayoutWidth(1280, 32) < 768).toBe(true);
  });

  it('falls back to the raw width when the text size cannot be read', () => {
    expect(toLayoutWidth(900, 0)).toBe(900);
    expect(toLayoutWidth(900, Number.NaN)).toBe(900);
  });
});
