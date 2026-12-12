import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  API,
  CUSTOMER,
  ORGANIZER,
  apiLogin,
  seedBrowserAuth,
  uniqueEmail,
  NEW_ACCOUNT_PASSWORD,
} from './helpers';
import { qaSignIn } from './qa-auth';

/**
 * Selling while the event is running (opt-in, PR 765), against a deployed stack.
 *
 * An organizer asked to keep selling to walk-ups and passers-by after the start. The unit tests
 * prove the rule; this proves the whole path on a real event whose session has REALLY started:
 * the storefront still offers the running date, a buyer can still book it, the counter lists it
 * as "On now", and the two cut-offs (setting off, stop-before-end) refuse it again.
 */
const ORGANIZER_EMAIL = 'owner@eticketsgo.test';
const SEED = process.env.QA_SEED_PASSWORD || undefined;
const SHOTS = process.env.SHOTS_DIR ?? 'test-results/sell-during-event';

interface Fixture {
  eventId: string;
  slug: string;
  sessionId: string;
  ticketTypeId: string;
  organizationId: string;
  title: string;
  futureSessionId: string;
  org: { Authorization: string };
  orgTokens: { accessToken: string; refreshToken: string };
}

async function publish(
  request: APIRequestContext,
  eventId: string,
  org: { Authorization: string },
) {
  await request.post(`${API}/events/${eventId}/submit`, { headers: org });
  let ev = await (await request.get(`${API}/events/${eventId}`, { headers: org })).json();
  if (ev.status !== 'PUBLISHED') {
    // Deployed QA: password plus second factor. The local stack CI starts: seed password only.
    const admin = SEED
      ? await qaSignIn(request, 'admin@eticketsgo.test')
      : await apiLogin(request, 'admin@eticketsgo.test');
    const r = await request.post(`${API}/admin/events/${eventId}/review`, {
      headers: { Authorization: `Bearer ${admin.accessToken}` },
      data: { decision: 'APPROVE' },
    });
    expect(r.ok(), `approve failed ${r.status()} ${await r.text()}`).toBe(true);
    ev = await (await request.get(`${API}/events/${eventId}`, { headers: org })).json();
  }
  expect(ev.status).toBe('PUBLISHED');
}

async function runningEvent(request: APIRequestContext): Promise<Fixture> {
  const orgTokens = await apiLogin(request, ORGANIZER_EMAIL, SEED);
  const org = { Authorization: `Bearer ${orgTokens.accessToken}` };
  const orgs = await (await request.get(`${API}/organizations`, { headers: org })).json();
  const organizationId = (Array.isArray(orgs) ? orgs : orgs.data)[0].id;
  const venues = await (
    await request.get(`${API}/venues?organizationId=${organizationId}`, { headers: org })
  ).json();
  const venueId = (Array.isArray(venues) ? venues : venues.data)[0].id;

  const created = await request.post(`${API}/events`, {
    headers: org,
    data: {
      organizationId,
      title: `QA Walk-up Night ${Date.now()}`,
      category: 'Community',
      venueId,
      feeMode: 'CUSTOMER_PAYS',
      isFree: true,
      sellDuringEvent: true,
      sellDuringEventStopMinutes: 0,
    },
  });
  const event = await created.json();
  expect(event.id, `event creation failed: ${JSON.stringify(event)}`).toBeTruthy();

  // Starts in ~70 s, so it is genuinely running when the checks run.
  const startsAt = new Date(Date.now() + 70_000);
  const sres = await request.post(`${API}/events/${event.id}/sessions`, {
    headers: org,
    data: {
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() + 3 * 3_600_000).toISOString(),
    },
  });
  const session = await sres.json();
  expect(session.id, `session creation failed: ${JSON.stringify(session)}`).toBeTruthy();
  const tt = await (
    await request.post(`${API}/events/ticket-types`, {
      headers: org,
      data: {
        eventSessionId: session.id,
        name: 'Walk-up entry',
        priceMinor: 0,
        quantityTotal: 100,
        maxPerOrder: 4,
      },
    })
  ).json();
  expect(tt.id, `ticket type failed: ${JSON.stringify(tt)}`).toBeTruthy();
  // A second showtime tomorrow: it must stay a normal upcoming date while the first one runs.
  const future = await (
    await request.post(`${API}/events/${event.id}/sessions`, {
      headers: org,
      data: {
        startsAt: new Date(Date.now() + 86_400_000).toISOString(),
        endsAt: new Date(Date.now() + 86_400_000 + 7_200_000).toISOString(),
      },
    })
  ).json();
  expect(future.id, `second session failed: ${JSON.stringify(future)}`).toBeTruthy();
  await request.post(`${API}/events/ticket-types`, {
    headers: org,
    data: {
      eventSessionId: future.id,
      name: 'Walk-up entry',
      priceMinor: 0,
      quantityTotal: 100,
      maxPerOrder: 4,
    },
  });
  await publish(request, event.id, org);

  const wait = startsAt.getTime() + 5_000 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  return {
    eventId: event.id,
    slug: event.slug,
    sessionId: session.id,
    ticketTypeId: tt.id,
    organizationId,
    title: event.title,
    futureSessionId: future.id,
    org,
    orgTokens,
  };
}

test.describe.configure({ mode: 'serial' });

test.describe('selling while the event is running', () => {
  test.setTimeout(240_000);
  let fx: Fixture;
  let buyer: { Authorization: string };
  let buyerTokens: { accessToken: string; refreshToken: string };

  test.beforeAll(async ({ request }) => {
    test.setTimeout(240_000);
    fx = await runningEvent(request);
    const email = uniqueEmail('walkup_buyer');
    await request.post(`${API}/auth/register`, {
      data: { email, password: NEW_ACCOUNT_PASSWORD, fullName: 'Walk Up Buyer' },
    });
    buyerTokens = await apiLogin(request, email, NEW_ACCOUNT_PASSWORD);
    buyer = { Authorization: `Bearer ${buyerTokens.accessToken}` };
  });

  const book = (request: APIRequestContext) =>
    request.post(`${API}/bookings`, {
      headers: buyer,
      data: {
        eventSessionId: fx.sessionId,
        items: [{ ticketTypeId: fx.ticketTypeId, quantity: 1 }],
        buyerName: 'Walk Up Buyer',
        buyerEmail: 'walkup@eticketsgo.test',
      },
    });

  test('1: the public event says the running date is started and still on sale', async ({
    request,
  }) => {
    const ev = await (await request.get(`${API}/public/events/${fx.slug}`)).json();
    const s = (ev.sessions ?? []).find((x: { id: string }) => x.id === fx.sessionId);
    expect(s, 'running session missing from the public event').toBeTruthy();
    expect(s.started).toBe(true);
    expect(new Date(s.salesCloseAt).getTime()).toBeGreaterThan(Date.now() + 2 * 3_600_000);
  });

  test('1b: the second showtime stays an ordinary upcoming date', async ({ request }) => {
    const ev = await (await request.get(`${API}/public/events/${fx.slug}`)).json();
    const f = (ev.sessions ?? []).find((x: { id: string }) => x.id === fx.futureSessionId);
    expect(f, 'future session missing').toBeTruthy();
    expect(f.started).toBe(false);
  });

  test('1c: the running event is found by search', async ({ request }) => {
    const res = await (
      await request.get(`${API}/public/events?q=${encodeURIComponent(fx.title)}`)
    ).json();
    const list = Array.isArray(res) ? res : (res.data ?? res.items ?? []);
    expect(list.map((e: { slug: string }) => e.slug)).toContain(fx.slug);
  });

  test('2: the storefront event page offers it with "Started at"', async ({ page, context }) => {
    await seedBrowserAuth(context, buyerTokens);
    await page.goto(`${CUSTOMER}/events/${fx.slug}`);
    await expect(page.getByText(/Started at/i).first()).toBeVisible({ timeout: 30_000 });
    await page.screenshot({ path: `${SHOTS}/storefront-running.png`, fullPage: true });
  });

  test('3: a buyer can still book after the start', async ({ request }) => {
    const res = await book(request);
    expect(res.status(), await res.text()).toBeLessThan(300);
  });

  test('3b: the new ticket has a QR at once and checks in', async ({ request }) => {
    const wallet = await (await request.get(`${API}/tickets`, { headers: buyer })).json();
    const mine = (Array.isArray(wallet) ? wallet : wallet.data).filter(
      (t: { eventSessionId?: string; sessionId?: string; qrToken?: string }) => t.qrToken,
    );
    expect(mine.length).toBeGreaterThan(0);
    const scan = await request.post(`${API}/checkins`, {
      headers: fx.org,
      data: { token: mine[0].qrToken, expectedSessionId: fx.sessionId },
    });
    expect(scan.ok(), await scan.text()).toBe(true);
    expect((await scan.json()).result).toBe('SUCCESS');
  });

  test('3c: the counter sells after the start, tickets issued at once', async ({ request }) => {
    const res = await request.post(`${API}/organizations/${fx.organizationId}/counter-sales`, {
      headers: fx.org,
      data: {
        eventSessionId: fx.sessionId,
        items: [{ ticketTypeId: fx.ticketTypeId, quantity: 1 }],
        buyerName: 'Counter Walk Up',
      },
    });
    expect(res.status(), await res.text()).toBeLessThan(300);
    expect((await res.json()).ticketCount).toBe(1);
  });

  test('4: the counter lists it as "On now"', async ({ page, context }) => {
    await seedBrowserAuth(context, fx.orgTokens);
    await page.goto(`${ORGANIZER}/organizer/counter`);
    // The counter's date picker is a <select>; the running date is an option labelled "On now".
    const option = page.locator('option', { hasText: /On now: QA Walk-up Night/ }).first();
    await expect(option).toHaveCount(1, { timeout: 30_000 });
    const value = await option.getAttribute('value');
    await option.locator('xpath=..').selectOption(value!);
    await page.screenshot({ path: `${SHOTS}/counter-on-now.png`, fullPage: true });
  });

  test('5: with the setting off, the started date is refused', async ({ request }) => {
    const off = await request.patch(`${API}/events/${fx.eventId}/sales-window`, {
      headers: fx.org,
      data: { sellDuringEvent: false, sellDuringEventStopMinutes: 0 },
    });
    expect(off.ok(), await off.text()).toBe(true);
    const res = await book(request);
    expect(res.status()).toBe(409);
    expect(await res.text()).toMatch(/already started/i);
  });

  test('6: a stop-before-end that has passed closes sales', async ({ request }) => {
    // Ends in ~3 h; stopping 179 min before the end means sales closed a minute after the start.
    const on = await request.patch(`${API}/events/${fx.eventId}/sales-window`, {
      headers: fx.org,
      data: { sellDuringEvent: true, sellDuringEventStopMinutes: 179 },
    });
    expect(on.ok(), await on.text()).toBe(true);
    await new Promise((r) => setTimeout(r, 65_000));
    const res = await book(request);
    expect(res.status()).toBe(409);
    expect(await res.text()).toMatch(/sales for this show have closed/i);
  });
});
