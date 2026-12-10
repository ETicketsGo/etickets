import { test, expect, type APIRequestContext } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { API, ORGANIZER, apiLogin, seedBrowserAuth } from './helpers';

/**
 * The organizer's seat designer, phase 2, on QA: a curved block, staggered rows, a block of boxes
 * sold whole, a block of tables, three landmarks and one row numbered right to left; saved,
 * published, copied to a second space, and the copy opened. Opt-in: SEATING_PHASE2=1, with
 * QA_SEED_PASSWORD, API_URL and ORGANIZER_URL (a local organizer-web talking to QA is fine).
 * Pictures go to SEATING_REVIEW_DIR/phase2.
 */
const ON = process.env.SEATING_PHASE2 === '1';
const OUT = join(process.env.SEATING_REVIEW_DIR ?? 'test-results/seating-review', 'phase2');
const bearer = (t: { accessToken: string }) => ({ Authorization: `Bearer ${t.accessToken}` });

async function must(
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
  expect(res.status(), `${path} -> ${res.status()} ${text.slice(0, 300)}`).toBeLessThan(300);
  return JSON.parse(text);
}

test.describe('seat designer, phase 2', () => {
  test.skip(!ON, 'set SEATING_PHASE2=1 (and QA_SEED_PASSWORD, API_URL, ORGANIZER_URL)');
  test.setTimeout(8 * 60_000);

  test('curve, stagger, boxes, tables, landmarks, renumber, publish, copy', async ({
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
      name: `Seating review Designer Venue ${run}`,
      capacity: 400,
      city: 'Hyderabad',
      country: 'India',
      region: 'Telangana',
      timezone: 'Asia/Kolkata',
    });
    const nameA = `Seating review Designer Hall ${run}`;
    const nameB = `Seating review Designer Copy ${run}`;
    const spaceA = await must(request, owner, 'post', `/venues/${venue.id}/spaces`, {
      name: nameA,
      capacity: 200,
      kind: 'SEATED_HALL',
    });
    const spaceB = await must(request, owner, 'post', `/venues/${venue.id}/spaces`, {
      name: nameB,
      capacity: 200,
      kind: 'SEATED_HALL',
    });
    const layout = await must(request, owner, 'post', `/screens/${spaceA.id}/seat-layouts`, {
      template: 'FLAT_HALL',
      basePriceMinor: 30000,
      name: 'Seating review phase 2',
    });

    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      timezoneId: 'Asia/Kolkata',
    });
    await seedBrowserAuth(ctx, owner);
    await ctx.addInitScript((id) => localStorage.setItem('etg_active_org', id), orgId);
    if (ORGANIZER.startsWith('http://localhost')) {
      // QA's API refuses the localhost origin: answer for it here. Nothing on the server changes.
      await ctx.route(`${API}/**`, async (route) => {
        const cors = {
          'access-control-allow-origin': ORGANIZER,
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
    const editUrl = `${ORGANIZER}/organizer/spaces/${spaceA.id}/layouts/${layout.id}/edit`;
    await page.goto(editUrl, { waitUntil: 'networkidle' });
    await expect(page.getByTestId('seat-grid')).toBeVisible({ timeout: 40_000 });
    await page.screenshot({ path: join(OUT, 'designer-start-1280.png'), fullPage: true });

    // Curve and stagger the main block.
    await page.getByRole('tab', { name: 'Section' }).click();
    await page.getByLabel('Curve').selectOption('60');
    await page.getByRole('button', { name: 'Stagger every other row' }).click();
    await expect(page.getByTestId('block-preview')).toBeVisible();

    // A block of boxes (sold whole) and a block of tables.
    await page.getByRole('button', { name: 'Add boxes' }).click();
    await page.locator('#units-count').fill('4');
    await page.locator('#units-seats').fill('4');
    await page.getByTestId('add-units').click();
    await expect(page.getByLabel('Sell each one as a whole')).toBeChecked();
    await page.getByRole('button', { name: 'Add tables' }).click();
    await page.locator('#units-count').fill('3');
    await page.locator('#units-seats').fill('6');
    await page.getByTestId('add-units').click();
    await expect(page.getByLabel('Drawn as')).toHaveValue('TABLES');
    await expect(page.getByLabel('Sell each one as a whole')).not.toBeChecked();

    // Three landmarks.
    for (const kind of ['ENTRANCE', 'EXIT', 'WALKWAY']) {
      await page.locator('#landmark-kind-new').selectOption(kind);
      await page.getByTestId('add-landmark').click();
    }
    await expect(page.getByTestId('landmark-Entrance')).toBeVisible();
    await expect(page.getByTestId('landmark-Exit')).toBeVisible();
    await expect(page.getByTestId('landmark-Walkway')).toBeVisible();

    // Row A of the hall, numbered from the right.
    await page.getByRole('tab', { name: /Selected/ }).click();
    await page.getByRole('button', { name: 'Select row A of Hall' }).click();
    await page.locator('#sel-numbering').selectOption('right');
    await page.getByRole('button', { name: 'Number seats', exact: true }).click();
    await expect(page.locator('[data-seat]').first()).toHaveAttribute('data-seat', /^A1[0-9]$/);
    await page.screenshot({ path: join(OUT, 'designer-built-1280.png'), fullPage: true });

    await page.getByTestId('save-draft').click();
    await expect(page.getByTestId('save-state')).toHaveText('All changes saved', {
      timeout: 30_000,
    });

    // Nothing lost on the server, nor on reload.
    const check = async () => {
      const saved = await must(request, owner, 'get', `/seat-layouts/${layout.id}/editor`);
      const doc = saved.document;
      const hall = doc.sections.find((s: any) => s.name === 'Hall');
      expect(hall.curveDeg).toBe(60);
      expect(hall.rows.map((r: any) => r.offsetHalf ?? 0).slice(0, 4)).toEqual([0, 1, 0, 1]);
      const boxes = doc.sections.find((s: any) => s.arrangement === 'BOXES');
      expect(boxes.soldWhole).toBe(true);
      expect(boxes.rows).toHaveLength(4);
      const tables = doc.sections.find((s: any) => s.arrangement === 'TABLES');
      expect(tables.rows).toHaveLength(3);
      expect(doc.landmarks.map((l: any) => l.label)).toEqual(['Entrance', 'Exit', 'Walkway']);
      expect(Number(hall.rows[0].labels[0])).toBeGreaterThan(Number(hall.rows[0].labels[1]));
    };
    await check();
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.getByTestId('landmark-Walkway')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('save-state')).toHaveText('All changes saved');
    await check();
    await page.screenshot({ path: join(OUT, 'designer-saved-1280.png'), fullPage: true });

    // Phone width.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(OUT, 'designer-saved-390.png'), fullPage: true });
    await page.getByRole('tab', { name: 'Section' }).click();
    await page.screenshot({ path: join(OUT, 'designer-block-tab-390.png'), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });

    // Publish.
    await page.getByRole('button', { name: 'Publish', exact: true }).first().click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /^(Confirm prices and )?[Pp]ublish$/ })
      .click();
    await page.waitForURL(`**/organizer/spaces/${spaceA.id}`, { timeout: 60_000 });

    // Copy it to the second space and open the copy.
    await page
      .getByRole('button', { name: /^Copy version \d+ to another space$/ })
      .first()
      .click();
    await page.screenshot({ path: join(OUT, 'copy-dialog-1280.png') });
    await page.locator('#copy-target').selectOption({ label: `${venue.name} - ${nameB}` });
    await page.getByTestId('copy-layout-go').click();
    await expect(page.getByRole('link', { name: 'Open the copy' })).toBeVisible({
      timeout: 30_000,
    });
    await page.screenshot({ path: join(OUT, 'copy-done-1280.png') });
    await page.getByRole('link', { name: 'Open the copy' }).click();
    await page.waitForURL(`**/organizer/spaces/${spaceB.id}/layouts/*/edit`, { timeout: 30_000 });
    await expect(page.getByTestId('landmark-Entrance')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('seat-grid')).toBeVisible();
    await page.screenshot({ path: join(OUT, 'copy-opened-1280.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(OUT, 'copy-opened-390.png'), fullPage: true });

    console.log(`QA names: venue "${venue.name}", spaces "${nameA}" and "${nameB}"`);
    await ctx.close();
  });
});
