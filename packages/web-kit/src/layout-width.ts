/**
 * The window's width in the terms the stylesheet's breakpoints use.
 *
 * The breakpoints are in `em` (design-tokens `breakpoints`), so they move with the reader's
 * default text size: at 200% text, `md:` starts at 1536px rather than 768px. A script that
 * compared `window.innerWidth` with 768 would pick the desktop arrangement while the
 * stylesheet drew the phone one. This scales the width to a 16px default instead, so
 * `layoutWidth() >= 768` agrees with `md:` at every text size.
 */
export function layoutWidth(): number {
  if (typeof window === 'undefined') return 0;
  return toLayoutWidth(window.innerWidth, defaultFontSizePx());
}

/** `width` in px for a reader whose default text size is `fontSizePx`, on a 16px basis. */
export function toLayoutWidth(width: number, fontSizePx: number): number {
  if (!(fontSizePx > 0)) return width;
  return (width * 16) / fontSizePx;
}

/*
  The reader's default text size. The apps set `html { font-size }` only in rem/% terms (never
  px), so the root's computed size is that default.
*/
function defaultFontSizePx(): number {
  const size = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(size) && size > 0 ? size : 16;
}
