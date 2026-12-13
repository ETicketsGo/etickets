import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { ADMIN, API, ORGANIZER, apiLogin, seedBrowserAuth, type AuthTokens } from './helpers';

/**
 * Deleting an event the ETicketsGo team has seen archives it, asks why, and leaves it traceable.
 *
 * On PROD an organizer deleted an approved, published event the day after it was approved, and
 * the admin console had nothing left to show (2026-12-13). Now:
 *  - the organizer's dialog says the event is archived rather than erased and asks for a reason;
 *  - the event leaves the organizer's list and the storefront;
 *  - the admin console lists it under Archived, says who archived it and why, and its history
 *    reads created, sent for review, approved, archived - with who acted in what role.
 *
 * Set LIFECYCLE_SHOTS to a folder to save desktop and phone screenshots of each screen.
 */
const SHOTS = process.env.LIFECYCLE_SHOTS;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };

async function shoot(page: Page, name: string, part?: Locator) {
  if (!SHOTS) return;
  for (const [label, size] of [
    ['desktop', DESKTOP],
    ['phone', PHONE],
  ] as const) {
    await page.setViewportSize(size);
    await page.waitForTimeout(300);
    const path = `${SHOTS}/${name}-${label}.png`;
    // A full-page shot draws the fixed sidebar over the middle of a long page; one card is clearer.
    if (part) await part.screenshot({ path });
    else await page.screenshot({ path, fullPage: true });
  }
  await page.setViewportSize(DESKTOP);
}

/** A free event of the seeded organizer, submitted and approved, so it is published. */
async function approvedEvent(request: APIRequestContext, owner: AuthTokens, admin: AuthTokens) {
  const auth = { Authorization: `Bearer ${owner.accessToken}` };
  const orgs = await (await request.get(`${API}/organizations`, { headers: auth })).json();
  const organizationId = (Array.isArray(orgs) ? orgs : orgs.data)[0].id;
  const venues = await (
    await request.get(`${API}/venues?organizationId=${organizationId}`, { headers: auth })
  ).json();
  const venueId = (Array.isArray(venues) ? venues : venues.data)[0].id;
  const title = `Pipecleaners Workshop ${Date.now()}`;
  const event = await (
    await request.post(`${API}/events`, {
      headers: auth,
      data: {
        organizationId,
        title,
        category: 'Workshop',
        venueId,
        feeMode: 'CUSTOMER_PAYS',
        isFree: true,
      },
    })
  ).json();
  expect(event.id, `event creation failed: ${JSON.stringify(event)}`).toBeTruthy();
  const start = Date.now() + 21 * 86_400_000;
  const session = await (
    await request.post(`${API}/events/${event.id}/sessions`, {
      headers: auth,
      data: {
        startsAt: new Date(start).toISOString(),
        endsAt: new Date(start + 2 * 3_600_000).toISOString(),
      },
    })
  ).json();
  await request.post(`${API}/events/ticket-types`, {
    headers: auth,
    data: {
      eventSessionId: session.id,
      name: 'Entry',
      priceMinor: 0,
      quantityTotal: 30,
      maxPerOrder: 4,
    },
  });
  await request.post(`${API}/events/${event.id}/submit`, { headers: auth });
  const reviewed = await request.post(`${API}/admin/events/${event.id}/review`, {
    headers: { Authorization: `Bearer ${admin.accessToken}` },
    data: { decision: 'APPROVE' },
  });
  // An organizer trusted to publish skips review; either way the event has been seen.
  expect([200, 201, 409]).toContain(reviewed.status());
  return { id: event.id as string, title, organizationId: organizationId as string };
}

test.describe('deleting a reviewed event archives it', () => {
  let owner: AuthTokens;
  let admin: AuthTokens;
  let event: { id: string; title: string; organizationId: string };

  test.beforeAll(async ({ request }) => {
    owner = await apiLogin(request, 'owner@eticketsgo.test');
    admin = await apiLogin(request, 'admin@eticketsgo.test');
    event = await approvedEvent(request, owner, admin);
  });

  test('the organizer is told it is archived, asked why, and it leaves their list', async ({
    browser,
    request,
  }) => {
    const context = await browser.newContext({ viewport: DESKTOP });
    await seedBrowserAuth(context, owner);
    const page = await context.newPage();
    await page.goto(`${ORGANIZER}/organizer/events`);
    await page.getByPlaceholder('Search events…').fill(event.title);
    await page.getByRole('button', { name: `More actions for ${event.title}` }).click();
    await page.getByRole('menuitem', { name: 'Delete event' }).click();

    const dialog = page.getByRole('dialog', { name: 'Delete this event?' });
    await expect(dialog).toContainText('will be archived rather than erased');
    const confirm = dialog.getByRole('button', { name: 'Delete event' });
    await expect(confirm).toBeDisabled();
    await dialog
      .getByLabel('Why are you deleting it?')
      .fill('Moving the workshop to a bigger hall');
    await expect(confirm).toBeEnabled();
    await shoot(page, 'organizer-delete-dialog');
    await confirm.click();

    await expect(
      page.getByText('Event removed from your list and archived. Buyers can no longer see it.'),
    ).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(event.title)).toHaveCount(0);

    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const row = await (await request.get(`${API}/events/${event.id}`, { headers: auth })).json();
    expect(row.status).toBe('ARCHIVED');
    expect(row.archiveReason).toBe('Moving the workshop to a bigger hall');

    // What the organizer sees on the event's own link afterwards.
    await page.goto(`${ORGANIZER}/organizer/events/${event.id}`);
    await expect(page.getByText('This event is archived')).toBeVisible({ timeout: 20_000 });
    await context.close();
  });

  test('the admin finds it under Archived, with who, why and its whole history', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: DESKTOP });
    await seedBrowserAuth(context, admin);
    const page = await context.newPage();

    await page.goto(`${ADMIN}/admin/events`);
    const archivedTab = page.getByRole('radio', { name: /Archived/ });
    await expect(archivedTab).toBeVisible({ timeout: 20_000 });
    await archivedTab.click();
    await expect(page).toHaveURL(/status=ARCHIVED/);
    const row = page.getByRole('row', { name: new RegExp(event.title) }).first();
    await expect(row).toBeVisible({ timeout: 20_000 });
    await shoot(page, 'admin-archived-filter');
    await row.click();

    await expect(page).toHaveURL(new RegExp(`/admin/events/${event.id}`), { timeout: 20_000 });
    await expect(page.getByText(/^Archived on /)).toBeVisible({ timeout: 20_000 });
    await expect(
      page.getByText('Reason: Moving the workshop to a bigger hall').first(),
    ).toBeVisible();

    const heading = page.getByRole('heading', { name: 'What happened to this event' });
    await expect(heading).toBeVisible({ timeout: 20_000 });
    const history = heading.locator('xpath=ancestor::div[contains(@class,"rounded-lg")][1]');
    await expect(history.getByText('Approved by the platform team')).toBeVisible({
      timeout: 20_000,
    });
    await expect(
      history.getByText(
        "Deleted, so archived instead: hidden from buyers and the organizer's list, kept here",
      ),
    ).toBeVisible();
    await expect(history.getByText(/\(organizer owner\)/).first()).toBeVisible();
    await heading.scrollIntoViewIfNeeded();
    await shoot(page, 'admin-event-history', history);
    await context.close();
  });
});
