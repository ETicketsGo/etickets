import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { API, CUSTOMER, apiLogin } from './helpers';
import { QA_ADMIN_TOTP_SECRET, qaSignIn } from './qa-auth';

/**
 * Seating phase 2 as a buyer sees it, on QA: a layout with a curved block, staggered rows, a
 * block of boxes sold whole, a block of tables and landmarks, saved through the designer document,
 * published and put on sale. The seat page (a local customer-web talking to QA) must draw each
 * shape, select a whole box from any of its seats, and the hold API must refuse a partial box.
 * Opt-in: SEATING_PHASE2=1, with QA_SEED_PASSWORD, QA_ADMIN_TOTP_SECRET, API_URL and CUSTOMER_URL.
 * Pictures go to SEATING_REVIEW_DIR/phase2.
 */
const ON = process.env.SEATING_PHASE2 === '1';
const OUT = join(process.env.SEATING_REVIEW_DIR ?? 'test-results/seating-review', 'phase2');
const bearer = (t: { accessToken: string }) => ({ Authorization: `Bearer ${t.accessToken}` });

async function call(
  request: APIRequestContext,
  tok: { accessToken: string },
  method: 'get' | 'post',
  path: string,
  data?: unknown,
) {
  let res = await request[method](`${API}${path}`, { headers: bearer(tok), data });
  for (let i = 0; i < 2 && res.status() >= 500; i++) {
    await new Promise((x) => setTimeout(x, 4000));
    res = await request[method](`${API}${path}`, { headers: bearer(tok), data });
  }
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { status: res.status(), body };
}

async function must(
  request: APIRequestContext,
  tok: { accessToken: string },
  method: 'get' | 'post',
  path: string,
  data?: unknown,
) {
  const r = await call(request, tok, method, path, data);
  expect(r.status, `${path} -> ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`).toBeLessThan(
    300,
  );
  return r.body;
}

const rect = (x1: number, y1: number, x2: number, y2: number) => [
  [x1, y1],
  [x2, y1],
  [x2, y2],
  [x1, y2],
];

/** The layout document: every phase 2 shape once. */
const DOC = {
  name: 'Phase 2 buyer review',
  categories: [
    { key: 'std', name: 'Standard', colorHex: '#2563EB', priceMinor: 60000, priceSuggested: false },
    { key: 'vip', name: 'Box', colorHex: '#7C3AED', priceMinor: 90000, priceSuggested: false },
    { key: 'tbl', name: 'Table', colorHex: '#059669', priceMinor: 70000, priceSuggested: false },
  ],
  sections: [
    {
      name: 'Orchestra',
      categoryKey: 'std',
      shape: rect(200, 230, 800, 430),
      labelX: 500,
      labelY: 330,
      tier: null,
      rotationDeg: 0,
      curveDeg: 50,
      rows: ['A', 'B', 'C', 'D', 'E'].map((label, i) => ({
        label,
        kinds: 'S'.repeat(10 + i * 2),
        firstCol: 0,
        offsetHalf: i % 2,
      })),
    },
    {
      name: 'Balcony',
      categoryKey: 'std',
      shape: rect(200, 460, 800, 640),
      labelX: 500,
      labelY: 550,
      tier: null,
      rotationDeg: 0,
      rows: [
        { label: 'F', kinds: 'S'.repeat(14), firstCol: 0 },
        { label: 'G', kinds: 'S'.repeat(14), firstCol: 0, offsetHalf: 1 },
        { label: 'H', kinds: 'S'.repeat(14), firstCol: 0 },
      ],
    },
    {
      name: 'Side boxes',
      categoryKey: 'vip',
      shape: rect(30, 230, 180, 640),
      labelX: 105,
      labelY: 430,
      tier: null,
      rotationDeg: 0,
      arrangement: 'BOXES',
      soldWhole: true,
      rows: [
        { label: 'Box 1', kinds: 'SSSS', firstCol: 0 },
        { label: 'Box 2', kinds: 'SSSSSS', firstCol: 0 },
        { label: 'Box 3', kinds: 'SSSS', firstCol: 0 },
        { label: 'Box 4', kinds: 'SSSSSS', firstCol: 0 },
      ],
    },
    {
      name: 'Tables',
      categoryKey: 'tbl',
      shape: rect(820, 230, 970, 640),
      labelX: 895,
      labelY: 430,
      tier: null,
      rotationDeg: 0,
      arrangement: 'TABLES',
      rows: [
        { label: '1', kinds: 'SSSSSS', firstCol: 0 },
        { label: '2', kinds: 'SSSSSS', firstCol: 0 },
        { label: '3', kinds: 'SSSS', firstCol: 0 },
      ],
    },
  ],
  zones: [],
  landmarks: [
    {
      kind: 'ENTRANCE',
      label: 'Main entrance',
      shape: rect(380, 860, 620, 940),
      labelX: 500,
      labelY: 900,
    },
    { kind: 'EXIT', label: 'Exit A', shape: rect(30, 780, 180, 860), labelX: 105, labelY: 820 },
    { kind: 'EXIT', label: 'Exit B', shape: rect(820, 780, 970, 860), labelX: 895, labelY: 820 },
    {
      kind: 'WALKWAY',
      label: 'Walkway',
      shape: rect(200, 650, 800, 720),
      labelX: 500,
      labelY: 685,
    },
    { kind: 'STAIRS', label: 'Stairs', shape: rect(820, 660, 970, 740), labelX: 895, labelY: 700 },
    { kind: 'BAR', label: 'Bar', shape: rect(30, 660, 180, 740), labelX: 105, labelY: 700 },
  ],
};

async function shot(page: Page, name: string) {
  await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });
}

/**
 * Every seat button sits inside the area the seat plan can show or scroll to: nothing is drawn
 * past the right edge of its scroll box with no way to reach it.
 */
async function expectInsideScroller(page: Page, what: string) {
  const reach = await page.evaluate(() => {
    const box = document.querySelector('[data-testid="seat-map-scroll"]') as HTMLElement;
    const left = box.getBoundingClientRect().left - box.scrollLeft;
    let furthest = 0;
    box
      .querySelectorAll('button[aria-label^="Seat"]')
      .forEach((b) => (furthest = Math.max(furthest, b.getBoundingClientRect().right)));
    return { furthest: furthest - left, scrollWidth: box.scrollWidth };
  });
  expect(reach.furthest, `${what}: a seat is past the scrollable area`).toBeLessThanOrEqual(
    reach.scrollWidth + 1,
  );
}

/** From the overview of the room, open one block. */
async function openBlock(page: Page, name: string) {
  const opener = page.getByRole('button', { name: new RegExp(name, 'i') }).first();
  await opener.click({ timeout: 20_000 });
  await page.locator('button[aria-label^="Seat"]').first().waitFor({ timeout: 60_000 });
  await page.waitForTimeout(800);
}

test.describe('seating phase 2, buyer side', () => {
  test.skip(!ON, 'set SEATING_PHASE2=1 (and the QA_* variables)');
  test.setTimeout(10 * 60_000);

  test('curved, staggered, boxes sold whole, tables and landmarks', async ({
    request,
    browser,
  }) => {
    mkdirSync(OUT, { recursive: true });
    const owner = await apiLogin(
      request,
      'owner@eticketsgo.test',
      process.env.QA_SEED_PASSWORD ?? '',
    );
    const orgs = await must(request, owner, 'get', '/organizations');
    const orgId = (Array.isArray(orgs) ? orgs : orgs.data)[0].id as string;
    const run = new Date().toISOString().slice(5, 16).replace(/[-:T]/g, '');

    const venue = await must(request, owner, 'post', '/venues', {
      organizationId: orgId,
      name: `Seating review Phase2 Buyer ${run}`,
      capacity: 600,
      city: 'Hyderabad',
      country: 'India',
      region: 'Telangana',
      timezone: 'Asia/Kolkata',
    });
    const space = await must(request, owner, 'post', `/venues/${venue.id}/spaces`, {
      name: `Seating review Phase2 hall ${run}`,
      capacity: 500,
      kind: 'ARENA',
    });
    const draft = await must(request, owner, 'post', `/screens/${space.id}/seat-layouts`, {
      template: 'PROSCENIUM',
      basePriceMinor: 60000,
      name: 'Phase 2 buyer review',
      rows: 1,
      seatsPerRow: 1,
    });
    await must(request, owner, 'post', `/seat-layouts/${draft.id}/editor`, DOC);
    await must(request, owner, 'post', `/seat-layouts/${draft.id}/publish`, {});
    const event = await must(request, owner, 'post', '/events', {
      organizationId: orgId,
      title: `Seating review phase 2 buyer ${run}`,
      category: 'Music',
      venueId: venue.id,
      feeMode: 'CUSTOMER_PAYS',
    });
    const start = Date.now() + 70 * 86_400_000;
    const session = await must(request, owner, 'post', `/events/${event.id}/sessions`, {
      startsAt: new Date(start).toISOString(),
      endsAt: new Date(start + 2 * 3_600_000).toISOString(),
      screenId: space.id,
      seatMapId: draft.id,
    });
    await must(request, owner, 'post', `/events/${event.id}/submit`, {});
    expect(QA_ADMIN_TOTP_SECRET, 'QA_ADMIN_TOTP_SECRET').not.toBe('');
    const admin = await qaSignIn(request, 'admin@eticketsgo.test');
    await must(request, admin, 'post', `/admin/events/${event.id}/review`, { decision: 'APPROVE' });

    // -- The public read carries the new fields ---------------------------------------------
    const pub = async (query = '') => {
      const res = await request.get(`${API}/public/shows/${session.id}/seats${query}`);
      expect(res.status()).toBe(200);
      return res.json();
    };
    const first = await pub();
    expect(first.landmarks?.length, 'landmarks on the overview').toBe(6);
    const blocks: any[] = first.view === 'overview' ? first.sections : [];
    const idOf = (name: string) => blocks.find((b) => b.name === name)?.id as string;
    const boxesRead = await pub(`?section=${idOf('Side boxes')}`);
    expect(boxesRead.landmarks?.length, 'landmarks on the seats view').toBe(6);
    const boxes = boxesRead.sections[0];
    expect(boxes.arrangement).toBe('BOXES');
    expect(boxes.soldWhole).toBe(true);
    const orchestra = (await pub(`?section=${idOf('Orchestra')}`)).sections[0];
    expect(orchestra.curveDeg).toBe(50);
    expect(orchestra.rows.some((r: any) => r.offsetHalf === 1)).toBe(true);

    // -- Holding part of a box is refused, holding all of it is not -------------------------
    const buyer = await qaSignIn(request, 'customer1@eticketsgo.test');
    const ticketTypeId = boxesRead.categories.find((c: any) => c.name === 'Box').ticketTypeId;
    const box2 = boxes.rows.find((r: any) => r.label === 'Box 2');
    expect(box2.seats).toHaveLength(6);
    const partial = await call(request, buyer, 'post', '/bookings', {
      eventSessionId: session.id,
      buyerName: 'Seating Review',
      buyerEmail: 'customer1@eticketsgo.test',
      items: [{ ticketTypeId, quantity: 3, seatIds: box2.seats.slice(0, 3).map((s: any) => s.id) }],
    });
    expect(partial.status, JSON.stringify(partial.body).slice(0, 300)).toBe(400);
    expect(JSON.stringify(partial.body)).toContain('sold as a whole');

    // -- The buyer's pages ------------------------------------------------------------------
    const sizes = [
      { tag: '1440', w: 1440, h: 900, mobile: false },
      { tag: '390', w: 390, h: 844, mobile: true },
    ];
    for (const sz of sizes) {
      const ctx = await browser.newContext({
        viewport: { width: sz.w, height: sz.h },
        isMobile: sz.mobile,
        hasTouch: sz.mobile,
        timezoneId: 'Asia/Kolkata',
      });
      if (CUSTOMER.startsWith('http://localhost')) {
        // A local customer-web talking to QA: QA's API refuses the localhost origin, so answer
        // for it here. Nothing on the server changes.
        await ctx.route(`${API}/**`, async (route) => {
          const cors = {
            'access-control-allow-origin': CUSTOMER,
            'access-control-allow-credentials': 'true',
            'access-control-allow-headers': '*',
            'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE',
          };
          if (route.request().method() === 'OPTIONS')
            return route.fulfill({ status: 204, headers: cors });
          const res = await route.fetch();
          await route.fulfill({ response: res, headers: { ...res.headers(), ...cors } });
        });
      }
      const page = await ctx.newPage();
      const open = async () => {
        await page.goto(`${CUSTOMER}/shows/${session.id}`, { waitUntil: 'domcontentloaded' });
        await page.getByTestId('venue-landmarks').first().waitFor({ timeout: 60_000 });
        await page.waitForTimeout(800);
      };

      await open();
      await expect(page.locator('[data-landmark="ENTRANCE"]')).toHaveCount(1);
      await expect(page.locator('[data-landmark-key="EXIT"]')).toHaveCount(1);
      await shot(page, `overview-${sz.tag}`);

      // Curved and staggered.
      await openBlock(page, 'Orchestra');
      await expect(page.getByTestId('shaped-block')).toBeVisible();
      await expect(page.locator('button[aria-label^="Seat"]')).toHaveCount(10 + 12 + 14 + 16 + 18);
      await shot(page, `curved-${sz.tag}`);

      // Straight rows, staggered by half a seat.
      await open();
      await openBlock(page, 'Balcony');
      await expect(page.getByTestId('shaped-block')).toHaveCount(0);
      // An ordinary block keeps the ticket count; the unit blocks below do not.
      await expect(page.getByText('How many tickets?')).toHaveCount(1);
      await shot(page, `balcony-staggered-${sz.tag}`);

      // Tables.
      await open();
      await openBlock(page, 'Tables');
      await expect(page.locator('[data-unit="Table 3"]')).toHaveCount(1);
      await expect(page.locator('button[aria-label^="Seat"]')).toHaveCount(16);
      await shot(page, `tables-${sz.tag}`);

      // Boxes: one tap on one seat takes the whole box.
      await open();
      await openBlock(page, 'Side boxes');
      await expect(page.locator('[data-unit="Box 2"]')).toHaveCount(1);
      await expect(page.locator('button[aria-label^="Seat"]')).toHaveCount(20);
      // The tap on a box decides the count, so there is no "How many tickets?" picker here.
      await expect(page.getByText('How many tickets?')).toHaveCount(0);
      await expectInsideScroller(page, 'every box, including the fourth');
      await shot(page, `boxes-${sz.tag}`);
      const box2Seats = page.locator('button[aria-label*="Box 2, 6 seats, sold together"]');
      await expect(box2Seats).toHaveCount(6);
      await box2Seats.nth(2).click();
      await expect(page.locator('button[aria-label^="Seat"][aria-pressed="true"]')).toHaveCount(6);
      await expect(page.getByText(/Box 2 - 6 seats, sold together/).first()).toBeVisible();
      await shot(page, `box-selected-${sz.tag}`);
      // Tapping any seat of it again lets the whole box go.
      await box2Seats.nth(5).click();
      await expect(page.locator('button[aria-label^="Seat"][aria-pressed="true"]')).toHaveCount(0);

      // Rotate the overview a quarter turn, then open a block by tapping it on the turned plan.
      await open();
      await page.getByTestId('venue-map-rotate').first().click();
      await expect(page.locator('svg[data-turns="1"]').first()).toBeVisible();
      await shot(page, `overview-rotated-${sz.tag}`);
      await openBlock(page, 'Side boxes');
      await expect(page.locator('[data-unit="Box 4"]')).toHaveCount(1);
      await expect(page.getByText('How many tickets?')).toHaveCount(0);
      // The seat plan turns too; the same seats are still there and a tap still takes the box.
      await page.getByTestId('seat-map-rotate').click();
      await expect(page.getByTestId('shaped-block')).toHaveAttribute('data-turns', '1');
      await expect(page.locator('button[aria-label^="Seat"]')).toHaveCount(20);
      await expectInsideScroller(page, 'the turned boxes');
      await shot(page, `boxes-rotated-${sz.tag}`);
      const turnedBox2 = page.locator('button[aria-label*="Box 2, 6 seats, sold together"]');
      await turnedBox2.nth(1).click();
      await expect(page.locator('button[aria-label^="Seat"][aria-pressed="true"]')).toHaveCount(6);
      await shot(page, `boxes-rotated-selected-${sz.tag}`);
      await ctx.close();
    }
  });
});
