import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * ── THE TYPOGRAPHY RATCHET ─────────────────────────────────────────────────────────
 * docs/design/RESPONSIVE-FOUNDATION.md, "Guardrails". Every size a person reads comes from the
 * type scale (`text-brand-*`), so a heading, a price or a label means the same thing on every
 * screen and changes in one place. The audit of 2026-12-07 found the opposite in 211 places:
 * sizes written by hand (`text-[0.9375rem]`), 21 of them below the 12px floor, and two scales
 * in use at once.
 *
 * Those are not all fixed at once - each is a visible change that needs its own screenshots -
 * so this test does two things instead:
 *
 * 1. NOTHING NEW. A file may not gain a hand-written size, a size under 12px, a hand-written
 *    line height / letter spacing / weight, a use of the legacy scale or an inline font style.
 *    A new file starts at zero. The failure names the file and the line.
 * 2. NOTHING SILENTLY BACK. When a file gets better, its number in
 *    typography-baseline.json must come down with it, so the gain cannot be spent later by
 *    somebody else. Regenerate with:
 *
 *      UPDATE_TYPOGRAPHY_BASELINE=1 npm test -w @eticketsgo/design-tokens
 *
 *    and commit the smaller file. Never raise a number by hand to make this pass.
 *
 * A component that genuinely needs a value outside the scale (a brand mark drawn to exact
 * geometry, a seat cell that must fit its box) is an EXCEPTION, listed below with its reason.
 * Exceptions are permanent and reviewed; the baseline is debt and only shrinks.
 */

const ROOT = resolve(__dirname, '../../..');
const BASELINE_FILE = resolve(__dirname, 'typography-baseline.json');

/** Where people's screens are built. Mobile apps have their own scale (RESPONSIVE-FOUNDATION.md). */
const SCANNED = [
  'apps/customer-web/app',
  'apps/customer-web/components',
  'apps/customer-web/lib',
  'apps/organizer-web/app',
  'apps/organizer-web/components',
  'apps/organizer-web/lib',
  'apps/admin-web/app',
  'apps/admin-web/components',
  'apps/admin-web/lib',
  'packages/web-kit/src',
];

type Metric = 'size' | 'sub12' | 'otherArbitrary' | 'legacyScale' | 'defaultScale' | 'inlineFont';
type Counts = Partial<Record<Metric, number>>;

/**
 * Values outside the scale that are deliberate. Each adds to what its file may contain, for good.
 * Add one only with a reason a reviewer can check against the design system.
 */
const EXCEPTIONS: Record<string, { allow: Counts; reason: string }> = {
  'packages/web-kit/src/wordmark.tsx': {
    allow: { size: 6, otherArbitrary: 3, inlineFont: 1 },
    reason:
      'The ETicketsGo wordmark is drawn to fixed geometry: its four lockup sizes, face, weight and letter spacing (-0.035em, the label at 0.16em) are part of the mark, like the gold dot, not a text setting. Its workspace label never renders under 12px (max(0.75rem, 0.5em)).',
  },
  'packages/web-kit/src/venue-map.tsx': {
    allow: { size: 1 },
    reason:
      'Labels inside an SVG venue drawing are in the units of the drawing and scale with it (viewBox), so a rem size would be wrong; each section is also a labelled control and listed beside the map.',
  },
  'apps/organizer-web/components/layout-thumbnail.tsx': {
    allow: { size: 1 },
    reason:
      'The section letter inside an SVG thumbnail, in viewBox units (it scales with the drawing); the thumbnail is either hidden as decoration or labelled as one image.',
  },
  'apps/organizer-web/app/organizer/_dashboard/desk.tsx': {
    allow: { inlineFont: 1 },
    reason:
      'A dashboard figure is text-brand-figure, shrunk only when a long amount would not fit its card: container units (100cqi) divided by its length, never under 16px (desk-model.ts figureSize). A class cannot carry a per-value size.',
  },
  'packages/web-kit/src/buyer-seat-map.tsx': {
    allow: { inlineFont: 1 },
    reason:
      'A seat number is sized from the seat it sits in (43% of the seat, which the map sizes to the room and the zoom) and is not drawn at all below 12px.',
  },
  'apps/customer-web/app/not-found.tsx': {
    allow: { inlineFont: 1 },
    reason:
      'The root 404 renders outside the locale layout and its stylesheet, so it names the shared stack (`fontStackText`) inline.',
  },
  'apps/customer-web/lib/share-image.tsx': {
    allow: { inlineFont: 2 },
    reason:
      'A social share image rendered by next/og, which accepts inline styles only (no stylesheet, no Tailwind), at a fixed 1200x630 canvas.',
  },
};

// A hand-written font size: text-[15px], text-[0.9375rem], text-[clamp(...)], text-[length:...].
const SIZE =
  /(?<![\w-])text-\[(?:length:)?(?:-?\d*\.?\d+(?:px|rem|em|vw|vh|vmin|vmax|%|ch)|clamp\(|calc\(|min\(|max\()[^\]\s"'`]*\]/g;
// A hand-written line height, letter spacing or numeric weight.
const OTHER = /(?<![\w-])(?:leading-\[[^\]\s"'`]+\]|tracking-\[[^\]\s"'`]+\]|font-\[\d{3}\])/g;
// The retired console scale and its display face (`text-caption`, `font-display` ...).
const LEGACY =
  /(?<![\w-])(?:text-(?:hero|h1|h2|h3|title|body|caption|button|display|headline|ui|micro)|font-display)(?![\w-])/g;
// Tailwind's own size scale (text-sm, text-xs ...): a second scale beside the brand one, which
// is how 14px and 12px text drifted apart in line height. Retired 2026-12-08; stays at zero.
const DEFAULT_SCALE = /(?<![\w-])text-(?:xs|sm|base|lg|xl|[2-9]xl)(?![\w-])/g;
// An inline font style in a component: style={{ fontSize: ... }} / fontFamily.
const INLINE = /\bfont(?:Size|Family)\s*:/g;

/** The smallest size a hand-written value can render at, in px, or null when it cannot be told. */
function minPx(token: string): number | null {
  const inner = token.slice(token.indexOf('[') + 1, -1).replace(/^length:/, '');
  const first = inner.startsWith('clamp(') ? inner.slice(6).split(',')[0] : inner;
  const m = /^(-?\d*\.?\d+)(px|rem|em)$/.exec(first.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] === 'px' ? n : n * 16;
}

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === '.next' || name === 'dist') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(tsx?|jsx?)$/.test(name) && !/\.(test|spec)\.[jt]sx?$/.test(name)) out.push(full);
  }
}

interface Finding {
  counts: Counts;
  lines: Record<Metric, string[]>;
}

function scanFile(path: string): Finding {
  const text = readFileSync(path, 'utf8');
  const lines: Record<Metric, string[]> = {
    size: [],
    sub12: [],
    otherArbitrary: [],
    legacyScale: [],
    defaultScale: [],
    inlineFont: [],
  };
  text.split('\n').forEach((line, i) => {
    const at = `${i + 1}: ${line.trim().slice(0, 140)}`;
    for (const m of line.match(SIZE) ?? []) {
      lines.size.push(at);
      const px = minPx(m);
      if (px !== null && px < 12) lines.sub12.push(at);
    }
    for (const _ of line.match(OTHER) ?? []) lines.otherArbitrary.push(at);
    for (const _ of line.match(LEGACY) ?? []) lines.legacyScale.push(at);
    for (const _ of line.match(DEFAULT_SCALE) ?? []) lines.defaultScale.push(at);
    for (const _ of line.match(INLINE) ?? []) lines.inlineFont.push(at);
  });
  const counts: Counts = {};
  for (const k of Object.keys(lines) as Metric[]) if (lines[k].length) counts[k] = lines[k].length;
  return { counts, lines };
}

function scanAll(): Record<string, Finding> {
  const files: string[] = [];
  for (const dir of SCANNED) walk(resolve(ROOT, dir), files);
  const result: Record<string, Finding> = {};
  for (const f of files.sort()) {
    const found = scanFile(f);
    if (Object.keys(found.counts).length) result[relative(ROOT, f).split(sep).join('/')] = found;
  }
  return result;
}

const METRICS: Metric[] = [
  'size',
  'sub12',
  'otherArbitrary',
  'legacyScale',
  'defaultScale',
  'inlineFont',
];

describe('typography ratchet (RESPONSIVE-FOUNDATION.md)', () => {
  const current = scanAll();

  if (process.env.UPDATE_TYPOGRAPHY_BASELINE === '1') {
    const next: Record<string, Counts> = {};
    for (const [file, f] of Object.entries(current)) {
      const allow = EXCEPTIONS[file]?.allow ?? {};
      const debt: Counts = {};
      for (const k of METRICS) {
        const n = (f.counts[k] ?? 0) - (allow[k] ?? 0);
        if (n > 0) debt[k] = n;
      }
      if (Object.keys(debt).length) next[file] = debt;
    }
    writeFileSync(BASELINE_FILE, JSON.stringify(next, null, 2) + '\n');
  }

  const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as Record<string, Counts>;

  it('adds no hand-written typography, and no text under 12px, anywhere', () => {
    const grew: string[] = [];
    for (const [file, f] of Object.entries(current)) {
      const allow = EXCEPTIONS[file]?.allow ?? {};
      for (const k of METRICS) {
        const limit = (baseline[file]?.[k] ?? 0) + (allow[k] ?? 0);
        const now = f.counts[k] ?? 0;
        if (now > limit) {
          grew.push(
            `${file}: ${k} ${limit} -> ${now}\n` + f.lines[k].map((l) => `      ${l}`).join('\n'),
          );
        }
      }
    }
    expect(
      grew,
      `Typography outside the scale was added. Use a text-brand-* size (tokens.ts brandTypeScale);\n` +
        `if a component truly needs a value outside it, add an EXCEPTION with its reason in\n` +
        `typography-guard.test.ts. See docs/design/RESPONSIVE-FOUNDATION.md.\n\n${grew.join('\n')}`,
    ).toEqual([]);
  });

  it('keeps the baseline as small as the code (a fixed file lowers its number)', () => {
    const stale: string[] = [];
    for (const [file, counts] of Object.entries(baseline)) {
      const allow = EXCEPTIONS[file]?.allow ?? {};
      for (const k of METRICS) {
        const recorded = counts[k] ?? 0;
        const now = Math.max(0, (current[file]?.counts[k] ?? 0) - (allow[k] ?? 0));
        if (now < recorded) stale.push(`${file}: ${k} recorded ${recorded}, now ${now}`);
      }
    }
    expect(
      stale,
      `These files improved. Lower their numbers so the gain is kept:\n` +
        `  UPDATE_TYPOGRAPHY_BASELINE=1 npm test -w @eticketsgo/design-tokens\n\n${stale.join('\n')}`,
    ).toEqual([]);
  });

  it('lists every exception against a file that still needs it', () => {
    const unused = Object.entries(EXCEPTIONS)
      .filter(([file, e]) =>
        METRICS.some((k) => (e.allow[k] ?? 0) > (current[file]?.counts[k] ?? 0)),
      )
      .map(([file]) => file);
    expect(unused, 'An exception allows more than its file uses; shrink or remove it.').toEqual([]);
  });

  it('can tell a size under the floor from one above it', () => {
    expect(minPx('text-[0.6875rem]')).toBe(11);
    expect(minPx('text-[11px]')).toBe(11);
    expect(minPx('text-[0.9375rem]')).toBe(15);
    expect(minPx('text-[clamp(1.0625rem,5vw,1.25rem)]')).toBe(17);
    expect(minPx('text-[length:var(--x)]')).toBeNull();
    expect('text-[#fff] text-[hsl(var(--a))]'.match(SIZE)).toBeNull();
    expect('sm:text-h2 text-brand-d2 text-title-case'.match(LEGACY)).toEqual(['text-h2']);
    expect('md:text-sm text-2xl text-sm-foo text-brand-ui'.match(DEFAULT_SCALE)).toEqual([
      'text-sm',
      'text-2xl',
    ]);
  });
});
