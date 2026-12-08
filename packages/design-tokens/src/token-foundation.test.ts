import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import { describe, expect, it } from 'vitest';
import preset from './tailwind-preset';
import {
  brandFontFamily,
  brandTypeScale,
  breakpointPx,
  breakpoints,
  FLUID_MAX_VIEWPORT_PX,
  FLUID_MIN_VIEWPORT_PX,
  fluidSize,
  fontFamily,
  fontStackText,
  indicFontFallback,
  layoutSpace,
  displayFit,
  displayFitFloor,
  printTypeScale,
} from './tokens';

/**
 * The responsive foundation (docs/design/RESPONSIVE-FOUNDATION.md), checked as arithmetic.
 *
 * tokens.ts is the source; tokens.css carries copies because CSS cannot import TypeScript. A copy
 * that drifts is the kind of bug nobody sees until two screens disagree, so every copy is read
 * back from the CSS here and compared, the way token-contrast.test.ts holds the colours.
 */

const CSS = readFileSync(resolve(__dirname, 'tokens.css'), 'utf8');

function cssVar(name: string): string {
  const m = new RegExp(`${name}:\\s*([^;]+);`).exec(CSS);
  if (!m) throw new Error(`${name} is not declared in tokens.css`);
  return m[1].trim().replace(/\s+/g, ' ');
}

/** Evaluate `clamp(a rem, b rem + c vw, d rem)` at a viewport width, in px (16px root). */
function clampAt(value: string, viewportPx: number): { min: number; max: number; at: number } {
  const m = /^clamp\(\s*([\d.]+)rem,\s*(-?[\d.]+)rem\s*\+\s*([\d.]+)vw,\s*([\d.]+)rem\s*\)$/.exec(
    value,
  );
  if (!m) throw new Error(`not a fluid clamp: ${value}`);
  const [min, b, c, max] = [m[1], m[2], m[3], m[4]].map(Number);
  const preferred = b * 16 + (c / 100) * viewportPx;
  return { min: min * 16, max: max * 16, at: Math.min(max * 16, Math.max(min * 16, preferred)) };
}

describe('the text stack is written once', () => {
  it('tokens.css --font-stack-text is the tokens.ts value', () => {
    expect(cssVar('--font-stack-text')).toBe(fontStackText);
  });

  it('names Inter first and keeps a fallback inside the variable', () => {
    // An unset --font-inter must not invalidate the declaration (the root 404's serif bug).
    expect(fontStackText.startsWith('var(--font-inter, Inter), Inter,')).toBe(true);
    expect(fontStackText.endsWith('sans-serif')).toBe(true);
  });
});

describe('fluid sizes run from 390px to 1280px and stop there', () => {
  it('fluidSize() is at its minimum at 390px and its maximum at 1280px', () => {
    const v = fluidSize(16, 32);
    expect(clampAt(v, FLUID_MIN_VIEWPORT_PX).at).toBeCloseTo(16, 1);
    expect(clampAt(v, FLUID_MAX_VIEWPORT_PX).at).toBeCloseTo(32, 1);
    expect(clampAt(v, 320).at).toBe(16);
    expect(clampAt(v, 3840).at).toBe(32);
  });

  const fluid = Object.entries(brandTypeScale).filter(([, [size]]) => size.startsWith('clamp('));

  it.each(fluid)('text-%s reaches its bounds at 390px and 1280px', (_name, [size]) => {
    const lo = clampAt(size, FLUID_MIN_VIEWPORT_PX);
    const hi = clampAt(size, FLUID_MAX_VIEWPORT_PX);
    expect(Math.abs(lo.at - lo.min)).toBeLessThan(0.1);
    expect(Math.abs(hi.at - hi.max)).toBeLessThan(0.1);
  });

  it('no brand size is below the 12px floor at any width', () => {
    for (const [name, [size]] of Object.entries(brandTypeScale)) {
      const px = size.startsWith('clamp(')
        ? clampAt(size, 320).min
        : Number(size.replace('rem', '')) * 16;
      expect(px, `text-${name}`).toBeGreaterThanOrEqual(12);
    }
  });

  it('reading sizes are fixed rem, so they follow the reader and not the window', () => {
    for (const name of ['brand-body', 'brand-lead', 'brand-control', 'brand-ui', 'brand-meta']) {
      expect(brandTypeScale[name][0]).toMatch(/^[\d.]+rem$/);
    }
  });
});

describe('layout space', () => {
  it('tokens.css --space-gutter and --space-section are the tokens.ts values', () => {
    expect(cssVar('--space-gutter')).toBe(layoutSpace.gutter);
    expect(cssVar('--space-section')).toBe(layoutSpace.section);
  });

  it('a console overrides the gutter with its own, tighter value', () => {
    const consoleBlock = CSS.slice(CSS.lastIndexOf(':root[data-console] {'));
    const m = /--space-gutter:\s*([^;]+);/.exec(consoleBlock);
    expect(m?.[1].trim()).toBe(layoutSpace.gutterConsole);
  });

  it('the storefront gutter is 16px on a phone and 40px from a laptop up; a console 16 -> 32', () => {
    expect(clampAt(layoutSpace.gutter, 320).at).toBe(16);
    expect(clampAt(layoutSpace.gutter, 3840).at).toBe(40);
    expect(clampAt(layoutSpace.gutterConsole, 3840).at).toBe(32);
  });
});

describe('the preset', () => {
  async function build(html: string): Promise<string> {
    const result = await postcss([
      tailwindcss({ presets: [preset], content: [{ raw: html, extension: 'html' }] }),
    ]).process('@tailwind utilities;', { from: undefined });
    return result.css;
  }

  it('generates container queries with Tailwind 4 names', async () => {
    const css = await build(
      '<section class="@container"><div class="@md:grid-cols-2 @lg/rail:flex"></div></section><aside class="@container/rail"></aside>',
    );
    expect(css).toContain('container-type: inline-size');
    expect(css).toContain('container-name: rail');
    expect(css).toMatch(/@container \(min-width: 28rem\)/);
    expect(css).toMatch(/@container rail \(min-width: 32rem\)/);
  });

  it('generates the new tokens only where they are used', async () => {
    const css = await build('<p class="text-brand-price px-gutter py-section"></p>');
    expect(css).toContain('font-size: 0.9375rem');
    expect(css).toContain('padding-left: var(--space-gutter)');
    expect(css).toContain('padding-top: var(--space-section)');
    expect(await build('<p class="text-brand-body"></p>')).not.toContain('@container');
  });

  it('is the one type scale: no console scale, no Tailwind sizes', async () => {
    expect(Object.keys(preset.theme?.fontSize ?? {}).sort()).toEqual(
      [...Object.keys(brandTypeScale), ...Object.keys(printTypeScale)].sort(),
    );
    const css = await build('<p class="text-sm text-xs text-caption text-h2 text-brand-ui"></p>');
    expect(css).toContain('.text-brand-ui');
    expect(css).not.toMatch(/\.text-(sm|xs|caption|h2)/);
  });

  it('caps the display sizes to their container, only where cqi is supported', async () => {
    const css = await build('<h1 class="text-brand-d1 text-brand-d3"></h1>');
    const plain = css.indexOf('.text-brand-d1 {');
    const supports = css.indexOf('@supports (font-size: 1cqi)');
    expect(plain).toBeGreaterThan(-1);
    // The cap comes after the plain size, so it wins where it applies and nowhere else.
    expect(supports).toBeGreaterThan(plain);
    expect(css.slice(supports)).toMatch(
      /\.text-brand-d1\s*\{\s*font-size: min\(clamp\([^;]+\), max\(11cqi, 1\.125rem\)\)/,
    );
    // A reading-size title is not capped.
    expect(css.slice(supports)).not.toContain('.text-brand-d3');
    for (const name of Object.keys(displayFit)) expect(brandTypeScale[name]).toBeDefined();
  });

  it('sets money and counts in tabular figures, so a column of amounts lines up', async () => {
    const css = await build(
      '<p class="text-brand-price text-brand-figure-sm text-brand-body"></p>',
    );
    for (const name of ['brand-price', 'brand-figure-sm'])
      expect(css).toMatch(
        new RegExp(`\\.text-${name}\\s*\\{[^}]*font-variant-numeric: tabular-nums`),
      );
    expect(css).not.toMatch(/\.text-brand-body\s*\{[^}]*font-variant-numeric/);
  });

  it('never lets the fit shrink a title below the reader text size', () => {
    // The floor is in rem, so it follows the reader's setting, and it is the lead size: a capped
    // title is never smaller than the largest reading text around it.
    expect(displayFitFloor).toMatch(/^[\d.]+rem$/);
    expect(displayFitFloor).toBe(brandTypeScale['brand-lead'][0]);
    // At 100% and 200% text on a 390px phone (358px column) the cap stays above the floor, so
    // the validated layout is unchanged; from 250% the floor, and so the reader, wins.
    const capPx = 0.11 * 358;
    const floorPx = (pct: number) => parseFloat(displayFitFloor) * 16 * (pct / 100);
    expect(floorPx(200)).toBeLessThan(capPx);
    expect(floorPx(250)).toBeGreaterThan(capPx);
  });

  it('keeps print in points, separate from the screen scale', async () => {
    for (const [, [size]] of Object.entries(printTypeScale)) expect(size).toMatch(/^[\d.]+pt$/);
    const css = await build('<p class="print:text-print-label text-brand-meta"></p>');
    expect(css).toMatch(/@media print\s*\{\s*\.print\\:text-print-label\s*\{\s*font-size: 8pt/);
  });

  it('puts the page-frame breakpoints in em, so 200% text moves the layout', async () => {
    const css = await build('<p class="md:hidden lg:flex"></p>');
    expect(css).toContain('@media (min-width: 48em)');
    expect(css).toContain('@media (min-width: 64em)');
    expect(css).not.toMatch(/min-width: \d+px/);
  });
});

describe('breakpoints', () => {
  it('are the familiar px widths at the usual 16px text size', () => {
    for (const [k, em] of Object.entries(breakpoints)) {
      expect(parseFloat(em) * 16).toBe(breakpointPx[k as keyof typeof breakpointPx]);
      expect(em.endsWith('em')).toBe(true);
    }
  });
});

describe('Indian scripts', () => {
  it('every stack reaches an Indian-script face before the generic family', () => {
    for (const stack of [fontFamily.sans, brandFontFamily.display, brandFontFamily.text]) {
      const list = [...stack] as string[];
      expect(list.at(-1)).toBe('sans-serif');
      for (const face of indicFontFallback) expect(list).toContain(face);
      expect(list.indexOf('Noto Sans Devanagari')).toBeGreaterThan(list.indexOf('Arial'));
    }
    expect(fontStackText).toContain("'Nirmala UI'");
  });
});
