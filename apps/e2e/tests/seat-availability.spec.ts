import { test, expect, type APIRequestContext } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { API, ORGANIZER, apiLogin, seedBrowserAuth } from './helpers';
import { QA_ADMIN_TOTP_SECRET, qaSignIn } from './qa-auth';

/**
 * Event seat availability on QA: a stadium event, its four corner blocks closed and one
 * other block hidden from the event's Seating page, checked against the public seat read,
 * then reopened. Opt-in: SEAT_AVAILABILITY=1, with QA_SEED_PASSWORD, QA_ADMIN_TOTP_SECRET,
 * API_URL and ORGANIZER_URL. Pictures go to SEATING_REVIEW_DIR/availability.
 */
const ON = process.env.SEAT_AVAILABILITY === '1';
const OUT = join(process.env.SEATING_REVIEW_DIR ?? 'test-results/seating-review', 'availability');
const bearer = (t: { accessToken: string }) => ({ Authorization: `Bearer ${t.accessToken}` });

async function call(
  request: APIRequestContext,
  tok: any,
  method: 'get' | 'post',
  path: string,
  data?: unknown,
) {
  const res = await request[method](`${API}${path}`, { headers: bearer(tok), data });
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
  tok: any,
  method: 'get' | 'post',
  path: string,
  data?: unknown,
) {
  let r = await call(request, tok, method, path, data);
  for (let i = 0; i < 2 && r.status >= 500; i++) {
    await new Promise((x) => setTimeout(x, 4000));
    r = await call(request, tok, method, path, data);
  }
  expect(r.status, `${path} -> ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`).toBeLessThan(
    300,
  );
  return r.body;
}

test.describe('event seat availability', () => {
  test.skip(!ON, 'set SEAT_AVAILABILITY=1 (and the QA_* variables)');
  test.setTimeout(10 * 60_000);

  test('stadium: close four corners, hide a block, check buyers, reopen', async ({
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
      name: `Seating review Availability Stadium ${run}`,
      capacity: 20000,
      city: 'Hyderabad',
      country: 'India',
      region: 'Telangana',
      timezone: 'Asia/Kolkata',
    });
    const space = await must(request, owner, 'post', `/venues/${venue.id}/spaces`, {
      name: `Seating review Stadium ${run}`,
      capacity: 500,
      kind: 'ARENA',
    });
    const layout = await must(request, owner, 'post', `/screens/${space.id}/seat-layouts`, {
      template: 'STADIUM',
      basePriceMinor: 60000,
      name: 'Seating review STADIUM',
    });
    await must(request, owner, 'post', `/seat-layouts/${layout.id}/publish`, {});
    const event = await must(request, owner, 'post', '/events', {
      organizationId: orgId,
      title: `Seating review availability ${run}`,
      category: 'Music',
      venueId: venue.id,
      feeMode: 'CUSTOMER_PAYS',
    });
    const start = Date.now() + 90 * 86_400_000;
    const session = await must(request, owner, 'post', `/events/${event.id}/sessions`, {
      startsAt: new Date(start).toISOString(),
      endsAt: new Date(start + 2 * 3_600_000).toISOString(),
      screenId: space.id,
      seatMapId: layout.id,
    });
    await must(request, owner, 'post', `/events/${event.id}/submit`, {});
    expect(QA_ADMIN_TOTP_SECRET, 'QA_ADMIN_TOTP_SECRET').not.toBe('');
    const admin = await qaSignIn(request, 'admin@eticketsgo.test');
    await must(request, admin, 'post', `/admin/events/${event.id}/review`, { decision: 'APPROVE' });

    const avail = () =>
      must(request, owner, 'get', `/events/${event.id}/seat-availability?sessionId=${session.id}`);
    const before = await avail();
    const names: string[] = before.sections.map((s: any) => s.name);
    const corners = names.filter((n) => /corner/i.test(n));
    expect(corners.length, `sections: ${names.join(', ')}`).toBe(4);
    const hiddenName = names.find((n) => !/corner/i.test(n))!;
    const cornerSeats = before.sections
      .filter((s: any) => corners.includes(s.name))
      .reduce((n: number, s: any) => n + s.onSale, 0);
    const hiddenSeats = before.sections.find((s: any) => s.name === hiddenName).onSale;
    expect(cornerSeats).toBeGreaterThan(0);

    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      timezoneId: 'Asia/Kolkata',
    });
    await seedBrowserAuth(ctx, owner);
    await ctx.addInitScript((id) => localStorage.setItem('etg_active_org', id), orgId);
    if (ORGANIZER.startsWith('http://localhost')) {
      // A local copy of the organizer console talking to QA: QA's API refuses the localhost
      // origin, so answer for it here. Nothing on the server changes.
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
    await page.goto(`${ORGANIZER}/organizer/events/${event.id}/seating`, {
      waitUntil: 'networkidle',
    });
    const panel = page.getByRole('region', { name: 'What is on sale' });
    await expect(panel).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('avail-onSale')).toHaveText(String(before.totals.onSale));
    await page.screenshot({ path: join(OUT, 'availability-before-1280.png'), fullPage: true });

    const pick = async (name: string, option: 'On sale' | 'Closed' | 'Hidden') => {
      await page
        .getByRole('radiogroup', { name: `${name} availability`, exact: true })
        .getByRole('radio', { name: option })
        .click();
      await expect(
        page
          .getByRole('radiogroup', { name: `${name} availability`, exact: true })
          .getByRole('radio', { name: option }),
      ).toHaveAttribute('aria-checked', 'true', { timeout: 20_000 });
    };
    // Big rooms start with their levels collapsed: open them all to reach the blocks.
    for (const b of await page.getByRole('button', { name: /^Show the blocks of/ }).all())
      await b.click();
    await page.screenshot({ path: join(OUT, 'availability-groups-1280.png'), fullPage: true });
    for (const c of corners) await pick(c, 'Closed');
    await pick(hiddenName, 'Hidden');

    const after = await avail();
    expect(after.totals.closed).toBe(cornerSeats);
    expect(after.totals.hidden).toBe(hiddenSeats);
    expect(after.totals.onSale).toBe(before.totals.onSale - cornerSeats - hiddenSeats);
    await expect(page.getByTestId('avail-closed')).toHaveText(String(cornerSeats));
    await expect(page.getByTestId('avail-hidden')).toHaveText(String(hiddenSeats));
    // The date card and the event header count from the same seats as the panel.
    const detail = await must(request, owner, 'get', `/events/${event.id}`);
    const counts = detail.sessions.find((x: any) => x.id === session.id).seatCounts;
    expect(counts).toMatchObject({ sellable: after.totals.onSale, available: after.totals.onSale });
    expect(counts.physical).toBe(before.totals.physical);
    await expect(
      page.getByText(`of ${after.totals.onSale.toLocaleString('en-IN')} seats on sale`).first(),
    ).toBeVisible();
    await page.screenshot({ path: join(OUT, 'availability-changed-1280.png'), fullPage: true });

    // Find a block, and the state chips.
    const find = page.getByRole('searchbox', { name: 'Find a block' });
    if (await find.count()) {
      await find.fill(corners[0]!.slice(0, 3));
      await page.screenshot({ path: join(OUT, 'availability-search-1280.png'), fullPage: true });
      await find.fill('');
    }
    await page.getByRole('button', { name: /^Closed \(/ }).click();
    await page.screenshot({
      path: join(OUT, 'availability-filter-closed-1280.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: /^All \(/ }).click();

    // What a buyer sees.
    const pub = await call(
      request,
      { accessToken: '' },
      'get',
      `/public/shows/${session.id}/seats`,
    );
    expect(pub.status).toBe(200);
    const secs: any[] = pub.body.sections;
    for (const c of corners) expect(secs.find((s) => s.name === c)?.state, c).toBe('CLOSED');
    expect(
      secs.find((s) => s.name === hiddenName),
      'hidden block is not shown',
    ).toBeUndefined();

    // Phone width.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(OUT, 'availability-changed-390.png'), fullPage: true });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow, 'no sideways scroll at 390').toBe(false);
    await page.setViewportSize({ width: 1280, height: 900 });

    // Reopen everything.
    for (const c of [...corners, hiddenName]) await pick(c, 'On sale');
    const reopened = await avail();
    expect(reopened.totals.onSale).toBe(before.totals.onSale);
    const pub2 = await call(
      request,
      { accessToken: '' },
      'get',
      `/public/shows/${session.id}/seats`,
    );
    const secs2: any[] = pub2.body.sections;
    for (const c of corners) expect(secs2.find((s) => s.name === c)?.state, c).toBe('ON_SALE');
    expect(secs2.find((s) => s.name === hiddenName)).toBeDefined();
    await ctx.close();
  });
});
