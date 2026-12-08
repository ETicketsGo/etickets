#!/usr/bin/env node
/**
 * The responsive rules from docs/design/RESPONSIVE-FOUNDATION.md, checked on every class string.
 *
 * Each rule below was a real defect in the 2026-12 sweep (PR #741): none of them fails a build,
 * a type check or an axe scan, and all of them only show at a phone width or at 200% text.
 *
 *   1. A responsive grid starts from one column. `grid sm:grid-cols-2` leaves the phone with an
 *      implicit `auto` column, which is as wide as its longest word, so a long title or an email
 *      pushes the whole page sideways. `grid grid-cols-1 sm:grid-cols-2` lets it shrink.
 *   2. Font sizes come from the type scale (`text-brand-*`, `print:text-print-*`). An arbitrary
 *      `text-[13px]` does not follow the reader's text size or the fluid scale. The few that
 *      must be fixed (SVG labels sized in viewBox units, the wordmark) are named below.
 *   3. Breakpoints are the em scale (sm..2xl). `min-[700px]:` is a px breakpoint, which does not
 *      move when the reader enlarges text, so 200% text gets the wide layout and overflows.
 *   4. A flexible track in a hand-written grid template is `minmax(0,1fr)`, not `1fr`. A bare
 *      `1fr` cannot shrink below its longest word, so "EVENEMENT" in a badge at 200% text
 *      widened the whole home page (QA, 2026-12-08).
 *
 *   node scripts/check-responsive.mjs
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';

const ROOTS = ['apps/customer-web', 'apps/organizer-web', 'apps/admin-web', 'packages/web-kit/src'];

/** Files allowed an arbitrary font size, and why. Keep this list short. */
const ARBITRARY_SIZE_ALLOWED = new Map([
  // SVG <text> in viewBox units: the drawing scales as a whole, so px here is not screen px.
  ['packages/web-kit/src/venue-map.tsx', 'SVG labels in viewBox units'],
  ['apps/organizer-web/components/layout-thumbnail.tsx', 'SVG label in viewBox units'],
  // The logo is artwork: it keeps its proportions at every size (RESPONSIVE-FOUNDATION.md 3).
  ['packages/web-kit/src/wordmark.tsx', 'logo artwork sized in px'],
]);

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return ['node_modules', '.next', 'dist', '.turbo'].includes(entry.name)
        ? []
        : sourceFiles(join(dir, entry.name));
    }
    return entry.name.endsWith('.tsx') ? [join(dir, entry.name)] : [];
  });
}

/** Comments are stripped: a class name in prose is not a class. */
const codeOnly = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');

const STRING = /(["'`])([^"'`\n]*?)\1/g;
const RESPONSIVE_COLS = /(^|\s)(?:sm|md|lg|xl|2xl|@[^\s:]+):grid-cols-/;
const BASE_COLS = /(^|\s)grid-cols-/;
const DISPLAY_GRID = /(^|\s)grid(\s|$)/;
const ARBITRARY_SIZE = /(^|\s)(?:[^\s:]+:)*text-\[[\d.]+(?:px|rem|em|pt)\]/;
const PX_BREAKPOINT = /(^|\s)(?:[^\s:]+:)*(?:min|max)-\[[\d.]+px\]:/;
const GRID_TEMPLATE = /grid-cols-\[([^\]\s]*)\]/g;

/** The top-level tracks of an arbitrary template: `a_minmax(0,1fr)_b` -> [a, minmax(0,1fr), b]. */
function tracks(template) {
  const out = [];
  let depth = 0;
  let current = '';
  for (const ch of template) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === '_' && depth === 0) {
      out.push(current);
      current = '';
    } else current += ch;
  }
  out.push(current);
  return out;
}

const offenders = [];
for (const root of ROOTS) {
  for (const file of sourceFiles(root)) {
    const rel = file.split(sep).join('/');
    const source = codeOnly(readFileSync(file, 'utf8'));
    for (const [, , classes] of source.matchAll(STRING)) {
      if (DISPLAY_GRID.test(classes) && RESPONSIVE_COLS.test(classes) && !BASE_COLS.test(classes))
        offenders.push(
          `${rel}: responsive grid with no base column ("${classes.trim()}") - add grid-cols-1`,
        );
      if (ARBITRARY_SIZE.test(classes) && !ARBITRARY_SIZE_ALLOWED.has(rel))
        offenders.push(
          `${rel}: arbitrary font size in "${classes.trim()}" - use a text-brand-* size`,
        );
      for (const [, template] of classes.matchAll(GRID_TEMPLATE))
        if (tracks(template).some((t) => /^[\d.]+fr$/.test(t)))
          offenders.push(`${rel}: bare fr track in grid-cols-[${template}] - write minmax(0,1fr)`);
      if (PX_BREAKPOINT.test(classes))
        offenders.push(`${rel}: px breakpoint in "${classes.trim()}" - use sm/md/lg/xl/2xl (em)`);
    }
  }
}

if (offenders.length > 0) {
  console.error(`\n${offenders.length} class string(s) break the responsive rules:\n`);
  for (const o of offenders) console.error(`  ${o}`);
  console.error('\nSee docs/design/RESPONSIVE-FOUNDATION.md, "Engineering standards".\n');
  process.exit(1);
}
console.log(
  `Responsive rules: every grid, font size and breakpoint follows the system (${ROOTS.length} roots).`,
);
