import { test, expect } from '@playwright/test';
import { QA_PASSWORD, QA_PASSWORD_SKIP_REASON, QA_SKIP_REASON, QA_VALIDATE } from './qa-target';
import { apiLogin, seedBrowserAuth, type AuthTokens } from './helpers';
import { chooseQuantity } from './ticket-quantity';

// Deployment-facing: skipped unless asked for. See qa-target.ts for why.
test.skip(!QA_VALIDATE, QA_SKIP_REASON);
test.skip(QA_VALIDATE && !QA_PASSWORD, QA_PASSWORD_SKIP_REASON);

/**
 * An organizer's promotion has to be findable by the person buying the ticket.
 *
 * ── THE DEFECT ─────────────────────────────────────────────────────────────────────
 * Checkout had a discount box, so the feature looked done — but it was a blank field. It
 * only helped a buyer who already knew the code. QA has had a live `FIRST10 — 10% off`
 * advertised on its sessions the whole time and nothing in the buying flow said so.
 *
 * The seat-picking screen HAS listed available offers for a while. General-admission
 * events never pass through a seat map, so for most of what this platform sells the list
 * simply did not exist — the same "built on one screen, never brought to the other" shape
 * as the price breakdown.
 */
const CUSTOMER = 'https://customer-web-qa.up.railway.app';
const API = 'https://api-qa-f580.up.railway.app/api';

let tokens: AuthTokens;
let owner: AuthTokens;
let target: { slug: string; sessionId: string; code: string } | null = null;
let couponId: string | null = null;
let heldBooking: string | null = null;

/*
  The offer is made here, not assumed.

  This test used to look for a code already advertised on QA (`FIRST10`). That code is gone, so
  the test failed for want of data rather than for anything the checkout does. It now publishes
  its own short-lived 10% code on a paid general-admission session the QA owner runs, through
  the same API the organizer console uses, and switches it off afterwards.
*/
test.beforeAll(async ({ request }) => {
  test.skip(!QA_VALIDATE, QA_SKIP_REASON);
  tokens = await apiLogin(request, 'customer1@eticketsgo.test', QA_PASSWORD);
  owner = await apiLogin(request, 'owner@eticketsgo.test', QA_PASSWORD);
  const auth = { authorization: `Bearer ${owner.accessToken}` };
  const orgs = new Set(
    (
      (await (await request.get(`${API}/organizations`, { headers: auth })).json()) as {
        id: string;
      }[]
    ).map((o) => o.id),
  );

  const list = await (await request.get(`${API}/public/events?pageSize=100`)).json();
  let organizationId = '';
  for (const e of list.data ?? list) {
    if ((e.fromPriceMinor ?? 0) <= 0) continue;
    const detail = await (await request.get(`${API}/public/events/${e.slug}`)).json();
    if (!orgs.has(detail.organizer?.id) || !detail.paidSalesReady || detail.ended) continue;
    const session = (detail.sessions ?? []).find(
      (s: { seatBased?: boolean; ticketTypes?: unknown[] }) =>
        !s.seatBased && (s.ticketTypes ?? []).length,
    );
    if (!session) continue;
    target = { slug: e.slug, sessionId: session.id, code: `QA-OFFER-${Date.now()}` };
    organizationId = detail.organizer.id;
    break;
  }
  expect(target, 'QA needs a paid GA session run by the QA owner').toBeTruthy();

  const created = await request.post(`${API}/coupons`, {
    headers: auth,
    data: {
      organizationId,
      code: target!.code,
      type: 'PERCENT',
      value: 10,
      maxRedemptions: 5,
      endsAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
      isPublic: true,
      publicLabel: '10% off (QA journey check)',
    },
  });
  expect(created.ok(), `creating the QA offer: ${created.status()}`).toBe(true);
  couponId = (await created.json()).id;
});

test.afterAll(async ({ request }) => {
  if (heldBooking)
    await request.post(`${API}/bookings/${heldBooking}/cancel`, {
      headers: { Authorization: `Bearer ${tokens.accessToken}` },
    });
  if (!couponId) return;
  const headers = { authorization: `Bearer ${owner.accessToken}` };
  // Delete it; a code that was applied to a booking cannot be deleted, so switch it off.
  const gone = await request.delete(`${API}/coupons/${couponId}`, { headers });
  if (!gone.ok())
    await request.patch(`${API}/coupons/${couponId}`, {
      headers,
      data: { status: 'INACTIVE', isPublic: false },
    });
});

test('the offers an organizer advertises are offered at checkout', async ({ page, context }) => {
  // The session advertises the code through the public endpoint a buyer's checkout reads, so a
  // pass means the list works rather than that there was nothing to list.
  const offers0 = await (
    await page.request.get(`${API}/bookings/offers/${target!.sessionId}`)
  ).json();
  expect(offers0.map((o: { code: string }) => o.code)).toContain(target!.code);

  await seedBrowserAuth(context, tokens);
  await page.goto(`${CUSTOMER}/events/${target!.slug}`, { waitUntil: 'networkidle' });
  await chooseQuantity(page.getByRole('group', { name: /^Quantity of / }).first(), 1);
  await page.getByRole('button', { name: /^Reserve/ }).click();
  await expect(page).toHaveURL(/\/booking\/.+\/payment/, { timeout: 40_000 });
  // Cancelled again at the end: QA allows a customer 3 bookings waiting for payment.
  heldBooking = /\/booking\/([^/]+)\/payment/.exec(page.url())?.[1] ?? null;

  // The organizer's code is on the screen, not something the buyer had to be told.
  const offers = page.getByRole('combobox', { name: /Available offers/i });
  await expect(offers).toBeVisible({ timeout: 30_000 });
  await expect(offers).toContainText(target!.code);

  /*
    And choosing it actually re-prices. A list that names a discount without applying one
    is a worse lie than no list: the buyer believes they got it.
  */
  const before = await page
    .getByText(/Total payable|Total/)
    .first()
    .innerText();
  await offers.selectOption(target!.code);
  await expect(page.getByText(/Discount code applied|Discount applied/i)).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText(/^-\s?[₹$]/)).toBeVisible();
  expect(before).toBeTruthy();
});
