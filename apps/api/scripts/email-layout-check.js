/*
  Email layout and contrast check (part of the email certification gate).

  Opens every rendered preview (npm run email:preview -- <dir>) in Chromium at a 320 px phone and
  a 600 px desktop width, in light and dark colour schemes, and fails when any message:
    - scrolls sideways (something wider than the screen),
    - has text smaller than 12 px,
    - has text below WCAG AA contrast (4.5:1, or 3:1 for large text) against its background,
    - has a button shorter than 40 px (hard to tap).

  Usage (from apps/api):
    npm run email:preview -- ../../.email-preview
    npm run email:layout -- ../../.email-preview

  Exit code 1 when anything fails; the report lists each message, mode and problem. A real mail
  client is still the final word (EMAIL-7): this catches what a browser engine can see.
*/
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { chromium } = require('@playwright/test');

const MODES = [
  ['light', 320],
  ['light', 600],
  ['dark', 320],
  ['dark', 600],
];

/** Runs in the page: the problems one message has in the current viewport and scheme. */
function inspectPage() {
  const issues = [];
  const doc = document.documentElement;
  if (doc.scrollWidth > window.innerWidth + 1)
    issues.push(`scrolls sideways (${doc.scrollWidth}px)`);
  const luminance = (colour) => {
    const m = colour.match(/[\d.]+/g);
    if (!m) return null;
    const [r, g, b, a] = m.map(Number);
    if (a === 0) return null;
    return [r, g, b]
      .map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      })
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  };
  const backgroundOf = (el) => {
    for (let e = el; e; e = e.parentElement) {
      const l = luminance(getComputedStyle(e).backgroundColor);
      if (l !== null) return l;
    }
    return 1;
  };
  let small = 0;
  const lowContrast = [];
  for (const el of document.body.querySelectorAll('*')) {
    const ownText = [...el.childNodes].some(
      (n) => n.nodeType === 3 && n.textContent.trim().length > 1,
    );
    if (!ownText) continue;
    const st = getComputedStyle(el);
    // The hidden preheader and similar: not seen, so not judged.
    if (
      st.display === 'none' ||
      st.visibility === 'hidden' ||
      st.maxHeight === '0px' ||
      st.opacity === '0' ||
      parseFloat(st.fontSize) <= 1
    )
      continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const size = parseFloat(st.fontSize);
    if (size < 12) small++;
    const fg = luminance(st.color);
    if (fg === null) continue;
    const bg = backgroundOf(el);
    const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    const large = size >= 24 || (size >= 18.66 && parseInt(st.fontWeight, 10) >= 700);
    if (ratio < (large ? 3 : 4.5))
      lowContrast.push(`${ratio.toFixed(2)}:1 "${el.textContent.trim().slice(0, 30)}"`);
  }
  if (small) issues.push(`${small} text element(s) under 12px`);
  if (lowContrast.length) issues.push(`low contrast ${lowContrast.slice(0, 3).join(' | ')}`);
  for (const a of document.querySelectorAll('a')) {
    const r = a.getBoundingClientRect();
    if (r.width && getComputedStyle(a).display !== 'inline' && r.height < 40) {
      issues.push(`button ${Math.round(r.height)}px tall "${a.textContent.trim().slice(0, 20)}"`);
    }
  }
  return issues;
}

async function main() {
  const dir = process.argv[2];
  if (!dir || !fs.existsSync(dir)) {
    console.error('Give the preview directory (from npm run email:preview).');
    process.exit(2);
  }
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.html') && f !== 'index.html')
    .sort();
  if (files.length === 0) {
    console.error(`No previews in ${dir}.`);
    process.exit(2);
  }
  const browser = await chromium.launch();
  const failures = [];
  try {
    for (const [colorScheme, width] of MODES) {
      const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme });
      const page = await context.newPage();
      for (const file of files) {
        await page.goto(pathToFileURL(path.join(dir, file)).href);
        const issues = await page.evaluate(inspectPage);
        if (issues.length) failures.push(`${colorScheme} ${width}px ${file}: ${issues.join('; ')}`);
      }
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(
    `Checked ${files.length} messages in ${MODES.length} modes: ${failures.length} problem(s).`,
  );
  for (const line of failures) console.log(`  ${line}`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
