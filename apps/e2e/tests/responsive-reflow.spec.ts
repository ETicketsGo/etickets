import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { API, ADMIN, CUSTOMER, ORGANIZER, apiLogin, seedBrowserAuth } from './helpers';

/**
 * The responsive matrix, in CI (docs/design/RESPONSIVE-FOUNDATION.md, "Guardrails").
 *
 * ── WHY THE ACCESSIBILITY SWEEP DID NOT CATCH THIS ─────────────────────────────────
 * accessibility-sweep.spec.ts runs axe on 72 routes and was green while every header in the
 * product broke at 200% text. axe reads the page as it is drawn at the default text size: it
 * checks names, roles, contrast and structure. It does not resize text, narrow the window or
 * measure whether anything scrolled sideways, so text resize (WCAG 1.4.4) and reflow (1.4.10)
 * are outside what it can see. This file measures them instead.
 *
 * For each key route of the three apps, at 320, 768 and 1280px, and at 390, 768 and 1280px
 * with the reader's default text size doubled (Chromium's own font-size setting, which moves the
 * `em` breakpoints exactly as a reader's setting would):
 *
 *   - the page must not scroll sideways (a table or a seat map scrolling inside its own box is
 *     fine; the page itself is not);
 *   - no visible text may render under 12px at the normal text size;
 *   - no text may be squeezed into a column a letter or two wide. That breaks nothing a scroll
 *     width can see: the install banner at 390px and 200% text set "offline tickets" one
 *     letter per line on a real phone (QA, 2026-12-08). The storefront fires the install
 *     prompt so the banner is measured too.
 *
 * It is a floor, like the sweep. The screenshot review in the PR is where layout quality is
 * judged.
 */

const CONDITIONS = [
  { width: 320, text: 1 },
  { width: 768, text: 1 },
  { width: 1280, text: 1 },
  { width: 390, text: 2 },
  { width: 768, text: 2 },
  { width: 1280, text: 2 },
] as const;

interface Measured {
  overflow: number;
  small: string[];
  squeezed: string[];
}

async function measure(page: Page): Promise<Measured> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const overflow = Math.max(0, doc.scrollWidth - window.innerWidth);
    const small: string[] = [];
    const squeezed: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && small.length < 5; node = walker.nextNode()) {
      const text = node.textContent?.trim();
      const el = node.parentElement;
      if (!text || !el) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || el.closest('[aria-hidden="true"] svg, svg')) continue;
      const box = el.getBoundingClientRect();
      const size = parseFloat(style.fontSize);
      // A box narrower than its own letters still shows its text, one letter per line.
      if (
        squeezed.length < 5 &&
        text.length >= 12 &&
        /\p{L}{6,}/u.test(text) &&
        box.width < 2.5 * size &&
        box.height > 3 * size &&
        !el.closest('.sr-only')
      )
        squeezed.push(`${Math.round(box.width)}px wide: "${text.slice(0, 30)}"`);
      if (box.width === 0 || box.height === 0) continue;
      // Visually hidden text (sr-only) is clipped to 1px; it is for screen readers.
      if (box.width <= 1 && box.height <= 1) continue;
      if (size < 12) small.push(`${size}px "${text.slice(0, 30)}" <${el.tagName.toLowerCase()}>`);
    }
    return { overflow, small, squeezed };
  });
}

async function check(page: Page, url: string): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Page.enable');
  const problems: string[] = [];
  for (const c of CONDITIONS) {
    await cdp.send('Page.setFontSizes', { fontSizes: { standard: 16 * c.text } });
    await page.setViewportSize({ width: c.width, height: c.width < 600 ? 800 : 1000 });
    await page.goto(url, { waitUntil: 'networkidle', timeout: 45_000 });
    await page.evaluate(() => document.fonts.ready);
    if (url.startsWith(CUSTOMER)) {
      // The install banner only appears on a browser's install prompt; offer one.
      await page.evaluate(() => {
        const prompt = Object.assign(new Event('beforeinstallprompt'), {
          prompt: () => Promise.resolve(),
          userChoice: Promise.resolve({ outcome: 'dismissed' }),
        });
        window.dispatchEvent(prompt);
      });
      await page.waitForTimeout(300);
    }
    const m = await measure(page);
    const at = `${c.width}px${c.text > 1 ? ' at 200% text' : ''}`;
    if (m.overflow > 1) problems.push(`${at}: the page scrolls sideways by ${m.overflow}px`);
    if (m.squeezed.length)
      problems.push(`${at}: text squeezed to a letter or two per line: ${m.squeezed.join('; ')}`);
    if (c.text === 1 && m.small.length)
      problems.push(`${at}: text under 12px: ${m.small.join('; ')}`);
  }
  expect(
    problems,
    `${url}\n${problems.join('\n')}\n\nSee docs/design/RESPONSIVE-FOUNDATION.md (validation matrix).`,
  ).toEqual([]);
}

async function firstEventSlug(request: APIRequestContext): Promise<string | undefined> {
  const res = await request.get(`${API}/public/events?page=1&pageSize=1`);
  if (!res.ok()) return undefined;
  const body = await res.json();
  const rows = Array.isArray(body) ? body : (body.data ?? []);
  return rows[0]?.slug;
}

test.describe('responsive reflow: the storefront', () => {
  for (const route of ['/', '/events', '/movies', '/login']) {
    test(`storefront ${route}`, async ({ page }) => {
      await check(page, `${CUSTOMER}${route}`);
    });
  }

  test('storefront /events/[slug]', async ({ page, request }) => {
    const slug = await firstEventSlug(request);
    test.skip(!slug, 'no published event in this environment');
    await check(page, `${CUSTOMER}/events/${slug}`);
  });
});

test.describe('responsive reflow: the organizer console', () => {
  test.describe.configure({ mode: 'serial' });
  let tokens: Awaited<ReturnType<typeof apiLogin>>;
  test.beforeAll(async ({ request }) => {
    tokens = await apiLogin(request, 'owner@eticketsgo.test');
  });
  test.beforeEach(async ({ context }) => {
    await seedBrowserAuth(context, tokens);
  });
  for (const route of ['/organizer', '/organizer/events']) {
    test(`organizer ${route}`, async ({ page }) => {
      await check(page, `${ORGANIZER}${route}`);
    });
  }
});

test.describe('responsive reflow: the admin console', () => {
  test.describe.configure({ mode: 'serial' });
  let tokens: Awaited<ReturnType<typeof apiLogin>>;
  test.beforeAll(async ({ request }) => {
    tokens = await apiLogin(request, 'admin@eticketsgo.test');
  });
  test.beforeEach(async ({ context }) => {
    await seedBrowserAuth(context, tokens);
  });
  for (const route of ['/admin', '/admin/events']) {
    test(`admin ${route}`, async ({ page }) => {
      await check(page, `${ADMIN}${route}`);
    });
  }
});
