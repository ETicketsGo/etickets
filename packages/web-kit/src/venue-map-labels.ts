/**
 * Fitting a block's name and price inside the block, in map units.
 *
 * Pure so it can be tested without a browser. The rule: a label never leaves its block. Try the
 * full name with the price, then a short name with the price, then the name alone, then the
 * short name alone; if none fits at a readable size, draw no text (the block still has its
 * accessible name, a tooltip and the list of blocks).
 */

export type Pt = [number, number];

/** Average glyph width as a fraction of font size, for a bold sans face. Slightly generous. */
const GLYPH = 0.62;
const MAX_NAME = 22;
const SECOND_RATIO = 0.8;

export interface LabelFit {
  /** Lines to draw, top to bottom, each with its own font size in map units. */
  lines: { text: string; size: number; role: 'name' | 'second' }[];
  /** True when the name was shortened ("North 1" -> "N1"). */
  shortened: boolean;
}

/** Length of the part of a horizontal (or vertical) line through (x, y) that lies inside `poly`. */
export function chordThrough(poly: Pt[], x: number, y: number, axis: 'x' | 'y'): number {
  const crossings: number[] = [];
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i];
    const [bx, by] = poly[(i + 1) % poly.length];
    const [a1, a2, b1, b2, at] = axis === 'x' ? [ay, ax, by, bx, y] : [ax, ay, bx, by, x];
    if (a1 === b1) continue;
    if ((a1 <= at && b1 > at) || (b1 <= at && a1 > at)) {
      crossings.push(a2 + ((at - a1) / (b1 - a1)) * (b2 - a2));
    }
  }
  crossings.sort((p, q) => p - q);
  // The span around the label point: nearest crossing each side of it.
  const here = axis === 'x' ? x : y;
  let lo = -Infinity;
  let hi = Infinity;
  for (const c of crossings) {
    if (c <= here) lo = Math.max(lo, c);
    else hi = Math.min(hi, c);
  }
  return Number.isFinite(lo) && Number.isFinite(hi) ? hi - lo : 0;
}

/** The room for text around (x, y): the chords through the point, less a margin. */
export function usableBox(poly: Pt[], x: number, y: number): { w: number; h: number } {
  const xs = poly.map((p) => p[0]);
  const ys = poly.map((p) => p[1]);
  const bw = Math.max(...xs) - Math.min(...xs);
  const bh = Math.max(...ys) - Math.min(...ys);
  // A chord can be the full width of a bounding box that a rotated shape does not fill; take
  // the smaller of chord and box. A text line sits at the point, so chords are the honest limit.
  const w = Math.min(chordThrough(poly, x, y, 'x'), bw);
  const h = Math.min(chordThrough(poly, x, y, 'y'), bh);
  return { w: w * 0.86 - 4, h: h * 0.86 - 4 };
}

/** "North 1" -> "N1", "NW corner" -> "NW", "Lower Bowl A" -> "LBA". One word stays as it is. */
export function shortName(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return name.trim();
  const first = words[0];
  const rest = words.slice(1);
  // "NW corner", "VIP lounge": a short acronym first word names the block already.
  if (/^[A-Z]{2,3}$/.test(first) && rest.every((w) => !/^\d+[A-Za-z]?$/.test(w))) return first;
  const last = words[words.length - 1];
  const numbered = /^\d+[A-Za-z]?$/.test(last);
  const head = (numbered ? words.slice(0, -1) : words).map((w) => w[0].toUpperCase()).join('');
  return numbered ? `${head}${last}` : head;
}

const widthOf = (text: string, size: number) => text.length * size * GLYPH;

/** The biggest common font size (name size) at which the lines fit the box, or 0 for none. */
function sizeFor(
  name: string,
  second: string | null,
  box: { w: number; h: number },
  maxSize: number,
): number {
  if (box.w <= 0 || box.h <= 0 || !name) return 0;
  let size = Math.min(maxSize, box.w / (name.length * GLYPH));
  if (second) {
    size = Math.min(size, box.w / (second.length * GLYPH * SECOND_RATIO));
    size = Math.min(size, box.h / (1 + SECOND_RATIO * 1.15) / 1.15);
  } else {
    size = Math.min(size, box.h / 1.15);
  }
  return size;
}

/**
 * Chooses what to write on a block.
 *
 * @param minSize the smallest font (map units) that is still legible; callers derive it from the
 *   zoom so a block drawn bigger on screen may hold longer text.
 */
export function fitLabel(opts: {
  poly: Pt[];
  at: Pt;
  name: string;
  second: string | null;
  minSize: number;
}): LabelFit {
  const { poly, at, name, second, minSize } = opts;
  const box = usableBox(poly, at[0], at[1]);
  const short = shortName(name);
  const options: { name: string; second: string | null; shortened: boolean }[] = [
    { name, second, shortened: false },
    ...(short !== name ? [{ name: short, second, shortened: true }] : []),
    ...(second ? [{ name, second: null, shortened: false }] : []),
    ...(second && short !== name ? [{ name: short, second: null, shortened: true }] : []),
  ];
  for (const o of options) {
    const size = sizeFor(o.name, o.second, box, Math.max(MAX_NAME, minSize * 1.5));
    if (size >= minSize) {
      const lines: LabelFit['lines'] = [{ text: o.name, size, role: 'name' }];
      if (o.second) lines.push({ text: o.second, size: size * SECOND_RATIO, role: 'second' });
      return { lines, shortened: o.shortened };
    }
  }
  return { lines: [], shortened: false };
}

export { widthOf as textWidth };
