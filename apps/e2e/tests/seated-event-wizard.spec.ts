import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { API, ORGANIZER, apiLogin, seedBrowserAuth } from './helpers';

/**
 * Choosing a seat map while creating an event.
 *
 * ── THE COMPLAINT THIS ANSWERS ─────────────────────────────────────────────────────
 * "I do not see seat map or layout while creating event."
 *
 * They were right, and it was not a missing control — the wizard had nothing to offer. Seat
 * maps hung off cinema screens and the booking path decided reserved-versus-general purely on
 * whether the experience was a MOVIE, so a theatre selling assigned seats for a concert could
 * only sell numbered quantities.
 *
 * The room is now the whole difference, and it is chosen where the sessions are, because that
 * is where the choice actually belongs: a run of shows can move between an auditorium and a
 * studio, and the same event is reserved seating in one and general admission in the other.
 */
const ORGANIZER_EMAIL = 'owner@eticketsgo.test';

/**
 * The seats the quick box started open in the full designer over the wizard. Publish them there
 * (confirming in the designer's own dialog) and the wizard carries on with the hall chosen.
 */
async function publishInWizardDesigner(page: Page) {
  const designer = page.getByTestId('wizard-designer');
  await designer.getByTestId('designer-publish').click();
  const confirm = page.getByRole('dialog', { name: /^Publish / });
  await confirm.getByRole('button', { name: /publish$/i }).click();
  await expect(designer).toHaveCount(0, { timeout: 60_000 });
}

/** A room in the organizer's own org with a published layout, so the picker has something. */
async function roomWithSeats(request: APIRequestContext, accessToken: string) {
  const auth = { Authorization: `Bearer ${accessToken}` };
  const stamp = Date.now();

  const orgs = await (await request.get(`${API}/organizations`, { headers: auth })).json();
  const organizationId = (Array.isArray(orgs) ? orgs : orgs.data)[0].id;
  const venues = await (
    await request.get(`${API}/venues?organizationId=${organizationId}`, { headers: auth })
  ).json();
  const venue = (Array.isArray(venues) ? venues : venues.data)[0];
  const venueId = venue.id;

  const cinema = await (
    await request.post(`${API}/cinemas`, {
      headers: auth,
      data: { organizationId, venueId, name: `Wizard Hall ${stamp}`, city: 'Hyderabad' },
    })
  ).json();
  const screen = await (
    await request.post(`${API}/cinemas/${cinema.id}/screens`, {
      headers: auth,
      data: { name: `Wizard Room ${stamp}`, screenType: '2D', capacity: 20 },
    })
  ).json();
  const mapResponse = await request.post(`${API}/screens/${screen.id}/seatmap`, {
    headers: auth,
    data: {
      name: 'Wizard layout',
      sections: [
        {
          name: 'Stalls',
          categoryName: 'Stalls',
          basePriceMinor: 45_000,
          rowLabels: ['A', 'B'],
          seatsPerRow: 5,
        },
      ],
    },
  });
  const map = await mapResponse.json();
  expect(mapResponse.ok(), `seat-map creation failed: ${JSON.stringify(map)}`).toBe(true);
  const roomsResponse = await request.get(
    `${API}/events/seating-rooms?organizationId=${organizationId}`,
    { headers: auth },
  );
  const rooms = await roomsResponse.json();
  expect(roomsResponse.ok(), `seating-room lookup failed: ${JSON.stringify(rooms)}`).toBe(true);
  expect(
    rooms.some(
      (room: { id: string; layoutId: string }) => room.id === screen.id && room.layoutId === map.id,
    ),
  ).toBe(true);
  return {
    organizationId,
    venueId,
    venueName: venue.name as string,
    roomName: `Wizard Room ${stamp}`,
    screenId: screen.id,
    layoutId: map.id as string,
  };
}

test.describe('creating an event with assigned seating', () => {
  test.describe.configure({ mode: 'serial' });

  let tokens: Awaited<ReturnType<typeof apiLogin>>;
  let room: Awaited<ReturnType<typeof roomWithSeats>>;

  test.beforeAll(async ({ request }) => {
    // Minted once — the auth throttle is deliberately tight and is not weakened for a test.
    tokens = await apiLogin(request, ORGANIZER_EMAIL, process.env.QA_SEED_PASSWORD || undefined);
    room = await roomWithSeats(request, tokens.accessToken);
  });

  test.beforeEach(async ({ context }) => {
    await seedBrowserAuth(context, tokens);
    await context.addInitScript((organizationId) => {
      localStorage.setItem('etg_active_org', organizationId);
    }, room.organizationId);
  });

  test('1: the wizard offers the rooms, and creates the event seated', async ({
    page,
    request,
  }) => {
    await page.goto(`${ORGANIZER}/organizer/events/new`, { waitUntil: 'networkidle' });
    await whereAndWhen(page, `Wizard Seated ${Date.now()}`, room.venueName, 120);

    /*
      The control the complaint was about, now one of the three answers to "How do people get
      in?". Nothing is chosen by default: every event created before this existed was general
      admission, and a wizard that quietly started seating them would change what drafts mean.
      It is offered because THIS venue has a space with a published seat map.
    */
    const seated = page.getByRole('radio', { name: 'Reserved seating' });
    await expect(seated).toBeEnabled();
    await expect(seated).not.toBeChecked();
    await seated.check();
    await page.getByLabel('Seat map').selectOption(room.layoutId);

    /*
      No ticket-type form. A seated session gets one per seat category the moment it is
      created, priced from the category — asking the organizer to invent a second set would
      produce two conflicting prices for the same night, and the room's would silently win.
    */
    await expect(page.getByText('Ticket types come from the seat map')).toBeVisible();
    await expect(page.locator('#tn0')).toHaveCount(0);

    await page.getByRole('button', { name: 'Continue' }).click(); // details - nothing required
    await page.getByRole('button', { name: 'Continue' }).click(); // review

    // Named, not counted: booking a run into the wrong auditorium is what this page catches.
    await expect(page.getByText(`Assigned seats: ${room.roomName}`)).toBeVisible();

    await page.getByRole('button', { name: 'Create draft event' }).click();
    // `[^/]+` alone also matches /organizer/events/NEW, so it would pass without a redirect.
    await expect(page).toHaveURL(/\/organizer\/events\/(?!new$)[^/]+$/, { timeout: 30_000 });

    /*
      What was WRITTEN, not what the review screen said. The wizard could render every one of
      the assertions above and still send the session without its room.
    */
    const eventId = page.url().split('/').pop()!;
    const res = await request.get(`${API}/events/${eventId}`, {
      headers: { Authorization: `Bearer ${tokens.accessToken}` },
    });
    const detail = await res.json();
    expect(res.ok(), `GET /events/${eventId} → ${res.status()} ${JSON.stringify(detail)}`).toBe(
      true,
    );
    expect(detail.sessions[0].screenId).toBe(room.screenId);
    // One ticket type, from the room's one seat category, at the category's price.
    expect(detail.sessions[0].ticketTypes).toHaveLength(1);
    expect(detail.sessions[0].ticketTypes[0].name).toBe('Stalls');
    expect(detail.sessions[0].ticketTypes[0].priceMinor).toBe(45_000);
    // Ten positions drawn, none of them aisles.
    expect(detail.sessions[0].ticketTypes[0].quantityTotal).toBe(10);
  });

  test('2: leaving it general admission still asks for ticket types', async ({ page }) => {
    // The half that proves the change is additive: the wizard an organizer already knows must
    // behave exactly as it did when they do not touch the new control.
    await page.goto(`${ORGANIZER}/organizer/events/new`, { waitUntil: 'networkidle' });
    await whereAndWhen(page, `Wizard Standing ${Date.now()}`, room.venueName, 121);

    // Nothing about tickets is asked until the organizer says how people get in.
    await expect(page.locator('#tn0')).toHaveCount(0);
    await page.getByRole('radio', { name: 'Paid - general admission' }).check();
    await expect(page.locator('#tn0')).toBeVisible();
    await expect(page.getByText('Ticket types come from the seat map')).toHaveCount(0);
  });

  test('3: the schedule says which room a session is in', async ({ page, request }) => {
    /*
      Not just THAT it is seated. "Reserved seating" alone repeats what the organizer already
      knew; the room is the fact they open the schedule to check, and the one that catches a
      session booked into the wrong auditorium while it can still be removed.
    */
    const auth = { Authorization: `Bearer ${tokens.accessToken}` };
    const event = await (
      await request.post(`${API}/events`, {
        headers: auth,
        data: {
          organizationId: room.organizationId,
          title: `Schedule Seated ${Date.now()}`,
          category: 'Music',
          venueId: room.venueId,
          feeMode: 'CUSTOMER_PAYS',
        },
      })
    ).json();
    await request.post(`${API}/events/${event.id}/sessions`, {
      headers: auth,
      data: {
        startsAt: new Date(Date.now() + 130 * 86_400_000).toISOString(),
        endsAt: new Date(Date.now() + 130 * 86_400_000 + 2 * 3_600_000).toISOString(),
        screenId: room.screenId,
      },
    });

    await page.goto(`${ORGANIZER}/organizer/events/${event.id}/sessions`, {
      waitUntil: 'networkidle',
    });
    /*
      Scoped to the table cell. The room's name also appears in the "Add session" picker on
      the same page, so an unscoped text match finds two elements and fails for a reason that
      has nothing to do with what the schedule says.
    */
    const cell = page.getByRole('cell', { name: new RegExp(room.roomName) });
    await expect(cell).toBeVisible({ timeout: 30_000 });
    await expect(cell).toContainText('Reserved seating');
  });
});

/**
 * A concert, through the first two steps to the tickets, by visible labels only: the venue is
 * found by searching its name, and the time is set with the "+2h" shortcut.
 */
async function whereAndWhen(page: Page, title: string, venueName: string, days: number) {
  await page.getByRole('radio', { name: 'Concert or live music' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Event title').fill(title);
  await page.getByRole('button', { name: 'Continue' }).click();
  const search = page.getByLabel('Search your venues');
  if (await search.isVisible()) await search.fill(venueName);
  await page.getByRole('radio', { name: venueName, exact: true }).check();
  const start = page
    .getByRole('group', { name: 'Performance 1' })
    .getByRole('group', { name: 'Starts at' });
  await start.getByLabel('Date').fill(dayAfter(days));
  await start.getByLabel('Time').selectOption('18:00');
  await page.getByRole('button', { name: '+2h' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
}

function dayAfter(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() + n);
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

test.describe('reserved seating at a venue that has no seat map yet', () => {
  /*
    -- THE COMPLAINT THIS ANSWERS -------------------------------------------------------------
    "I am creating an event in a theatre with 1000 seats ... seat map took me to a new page."
    Reserved seating was greyed out for a venue with no seat map, and the way to one was five
    screens in another tab. Now the tickets step sets the seats up itself, and the count built
    is the count asked for.
  */
  let tokens: Awaited<ReturnType<typeof apiLogin>>;
  let organizationId: string;

  test.beforeAll(async ({ request }) => {
    // QA_SEED_PASSWORD lets the same journey run against the deployed QA.
    tokens = await apiLogin(request, ORGANIZER_EMAIL, process.env.QA_SEED_PASSWORD || undefined);
    const orgs = await (
      await request.get(`${API}/organizations`, {
        headers: { Authorization: `Bearer ${tokens.accessToken}` },
      })
    ).json();
    organizationId = (Array.isArray(orgs) ? orgs : orgs.data)[0].id;
  });

  test.beforeEach(async ({ context }) => {
    await seedBrowserAuth(context, tokens);
    await context.addInitScript((id) => localStorage.setItem('etg_active_org', id), organizationId);
  });

  test('4: a new 1,000-seat theatre is seated without leaving the wizard', async ({
    page,
    request,
  }) => {
    const stamp = Date.now();
    await page.goto(`${ORGANIZER}/organizer/events/new`, { waitUntil: 'networkidle' });
    await page.getByRole('radio', { name: 'Concert or live music' }).check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Event title').fill(`Inline Seating ${stamp}`);
    await page.getByRole('button', { name: 'Continue' }).click();

    await page.getByRole('radio', { name: 'New venue' }).click();
    await page.locator('#vname').fill(`Inline Theatre ${stamp}`);
    await page.locator('#vcity').fill('Boise');
    await page.locator('#vcap').fill('1000');
    const start = page
      .getByRole('group', { name: 'Performance 1' })
      .getByRole('group', { name: 'Starts at' });
    await start.getByLabel('Date').fill(dayAfter(140));
    await start.getByLabel('Time').selectOption('18:00');
    await page.getByRole('button', { name: '+2h' }).click();
    await page.getByRole('button', { name: 'Continue' }).click();

    // Offered, not greyed out, although this venue has no seat map yet.
    const seated = page.getByRole('radio', { name: 'Reserved seating' });
    await expect(seated).toBeEnabled();
    await seated.check();

    const panel = page.getByTestId('quick-seating');
    await expect(panel).toBeVisible();
    // A venue called a theatre opens as one; this test builds rows facing a stage.
    await expect(page.getByTestId('room-shape-PROSCENIUM')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('room-shape-ROWS').click();
    // The capacity typed on the venue is the first answer.
    await expect(page.locator('#qs-seats')).toHaveValue('1000');
    await page.getByRole('button', { name: 'Add a price level' }).click();
    await expect(page.locator('#qs-name0')).toHaveValue('Premium');
    await expect(page.locator('#qs-name1')).toHaveValue('Standard');
    await page.locator('#qs-price0').fill('900');
    await page.locator('#qs-price1').fill('500');
    await expect(panel.locator('figcaption')).toContainText('25 rows of 40');
    await expect(panel.locator('figcaption')).toContainText('1,000 seats');
    await page.screenshot({ path: test.info().outputPath('seating-panel.png'), fullPage: true });

    // No wheelchair-space count to type: the system places none.
    await expect(page.locator('#qs-wheelchair')).toHaveCount(0);
    await page.getByRole('button', { name: 'Next: check and edit the seats' }).click();
    const designer = page.getByTestId('wizard-designer');
    await expect(designer.getByTestId('seat-grid')).toBeVisible({ timeout: 60_000 });
    await expect(designer.getByTestId('total-bookable')).toHaveText('1,000');
    await expect(designer.getByTestId('total-accessible')).toHaveText('0');
    await publishInWizardDesigner(page);
    await expect(panel).toHaveCount(0, { timeout: 30_000 });
    // The new hall is chosen for the date: nothing left to pick.
    await expect(page.getByLabel('Seat map')).not.toHaveValue('');
    await page.screenshot({ path: test.info().outputPath('seating-done.png'), fullPage: true });

    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText('Assigned seats: Main hall')).toBeVisible();
    await page.getByRole('button', { name: 'Create draft event' }).click();
    await expect(page).toHaveURL(/\/organizer\/events\/(?!new$)[^/]+$/, { timeout: 30_000 });

    // What was written: two ticket types from the two levels, 1,000 seats between them.
    const eventId = page.url().split('/').pop()!;
    const res = await request.get(`${API}/events/${eventId}`, {
      headers: { Authorization: `Bearer ${tokens.accessToken}` },
    });
    const detail = await res.json();
    expect(res.ok(), JSON.stringify(detail)).toBe(true);
    const types = detail.sessions[0].ticketTypes as {
      name: string;
      priceMinor: number;
      quantityTotal: number;
    }[];
    expect(types.map((t) => [t.name, t.priceMinor]).sort()).toEqual([
      ['Premium', 90_000],
      ['Standard', 50_000],
    ]);
    expect(types.reduce((n, t) => n + t.quantityTotal, 0)).toBe(1000);
  });

  test('7: Continue builds the seats, and an area can have its own price', async ({
    page,
    request,
  }) => {
    /*
      Owner, 2026-12-10: Continue under a filled-in box refused with "press Create seating" (a
      button that does not exist), and a theatre took only 3 prices. Continue now does what the
      box's own button does, and any area can be given its own price.
    */
    const stamp = Date.now();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${ORGANIZER}/organizer/events/new`, { waitUntil: 'networkidle' });
    await page.getByRole('radio', { name: 'Concert or live music' }).check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Event title').fill(`Area Prices ${stamp}`);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('radio', { name: 'New venue' }).click();
    await page.locator('#vname').fill(`Area Price Theatre ${stamp}`);
    await page.locator('#vcity').fill('Boise');
    await page.locator('#vcap').fill('800');
    const start = page
      .getByRole('group', { name: 'Performance 1' })
      .getByRole('group', { name: 'Starts at' });
    await start.getByLabel('Date').fill(dayAfter(150));
    await start.getByLabel('Time').selectOption('18:00');
    await page.getByRole('button', { name: '+2h' }).click();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('radio', { name: 'Reserved seating' }).check();
    const panel = page.getByTestId('quick-seating');
    await expect(page.getByTestId('room-shape-PROSCENIUM')).toHaveAttribute('aria-checked', 'true');
    await expect(panel.getByTestId('template-seating')).toBeVisible({ timeout: 30_000 });

    // Continue with no prices: the box says what is missing, at the field. No dead-end message.
    const next = page.getByRole('button', { name: 'Continue', exact: true });
    await next.click();
    await expect(panel.getByText('Enter a price.').first()).toBeVisible();
    await expect(page.getByText(/press Create seating/)).toHaveCount(0);
    await expect(page.getByTestId('wizard-designer')).toHaveCount(0);
    await expect(page.locator(':focus')).toHaveAttribute('aria-invalid', 'true');

    // One price per kind. A fixed field stops being red at once; the others stay red.
    const kindInputs = panel.locator('input[id^="ts-price-"]');
    const kinds = await kindInputs.count();
    expect(kinds).toBe(3);
    const kindPrice = new Map<string, number>();
    for (let i = 0; i < kinds; i++) {
      const input = kindInputs.nth(i);
      const name = (await input.getAttribute('id'))!.replace('ts-price-', '');
      kindPrice.set(name, 400 + 100 * i);
      await input.fill(String(400 + 100 * i));
      if (i === 0) {
        await expect(input).toHaveAttribute('aria-invalid', 'false');
        await expect(kindInputs.nth(1)).toHaveAttribute('aria-invalid', 'true');
      }
    }
    await expect(panel.getByText('Enter a price.')).toHaveCount(0);

    // More than 3 prices: the front rows of one area, and a whole other area.
    await panel.getByRole('button', { name: 'More prices: front rows or single areas' }).click();
    const cards = panel.getByTestId('area-prices').locator('[data-testid^="area-price-"]');
    expect(await cards.count()).toBe(3);
    const area = (await cards.nth(0).getAttribute('data-testid'))!.replace('area-price-', '');
    const area2 = (await cards.nth(1).getAttribute('data-testid'))!.replace('area-price-', '');
    await cards.nth(0).locator('input[id^="ts-area-price-"]').fill('1234');
    // A row count past the area's rows is pointed out only on Continue, and then fixed.
    await cards.nth(0).locator('input[id^="ts-area-rows-"]').fill('999');
    await next.click();
    await expect(cards.nth(0).getByText(/or empty for all/)).toBeVisible();
    await expect(page.getByTestId('wizard-designer')).toHaveCount(0);
    await cards.nth(0).locator('input[id^="ts-area-rows-"]').fill('3');
    await expect(cards.nth(0).getByText(/or empty for all/)).toHaveCount(0);
    await cards.nth(1).locator('input[id^="ts-area-price-"]').fill('777');
    await expect(panel.getByRole('button', { name: /\(2 set\)/ })).toBeVisible();
    await panel.getByTestId('area-prices').screenshot({
      path: test.info().outputPath('area-prices-1280.png'),
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await panel.getByTestId('area-prices').scrollIntoViewIfNeeded();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    await page.screenshot({ path: test.info().outputPath('area-prices-390.png') });
    await page.setViewportSize({ width: 1280, height: 900 });

    // The bottom Continue opens the designer, as the box's own button does.
    await next.click();
    const designer = page.getByTestId('wizard-designer');
    await expect(designer.getByTestId('seat-grid')).toBeVisible({ timeout: 60_000 });
    await page.screenshot({ path: test.info().outputPath('area-prices-designer.png') });
    // The block with dearer front rows says "from", so its lowest price is not read as all.
    await expect(designer.locator('svg text', { hasText: /from.*400/i }).first()).toBeVisible();
    // Fix 3: the whole Dress circle has its own price, so its empty kind is not in the list.
    const pricesTab = designer.getByRole('tab', { name: /Prices/ });
    await expect(pricesTab).toContainText('4');
    await pricesTab.click();
    await expect(designer.getByText(/^Dress circle area$/).first()).toBeAttached();
    await page.screenshot({ path: test.info().outputPath('area-prices-designer-prices.png') });

    // Fix 2: the organizer puts the Balcony block on the Stalls price in the designer, goes
    // back, and types a Balcony price in the box. The designer's choice stands, and they are told.
    await designer.locator('#block-pick').selectOption({ label: 'Balcony' });
    await designer.getByRole('tab', { name: /Block/ }).click();
    const stallsOption = await designer
      .locator('#section-category option', { hasText: /^Stalls \(/ })
      .getAttribute('value');
    await designer.locator('#section-category').selectOption(stallsOption!);
    await designer.getByRole('button', { name: 'Back to the event' }).click();
    await expect(designer).toHaveCount(0, { timeout: 30_000 });
    await cards.nth(2).locator('input[id^="ts-area-price-"]').fill('999');
    await next.click();
    await expect(designer.getByTestId('seat-grid')).toBeVisible({ timeout: 60_000 });
    await expect(designer.getByTestId('kept-prices')).toContainText('Balcony');
    await page.screenshot({ path: test.info().outputPath('area-prices-kept.png') });
    await publishInWizardDesigner(page);
    await expect(panel).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByLabel('Seat map')).not.toHaveValue('');
    await next.click();
    await next.click();
    await page.getByRole('button', { name: 'Create draft event' }).click();
    await expect(page).toHaveURL(/\/organizer\/events\/(?!new$)[^/]+$/, { timeout: 30_000 });

    // Published: every kind at its price, plus the area at its own.
    const eventId = page.url().split('/').pop()!;
    const res = await request.get(`${API}/events/${eventId}`, {
      headers: { Authorization: `Bearer ${tokens.accessToken}` },
    });
    const detail = await res.json();
    expect(res.ok(), JSON.stringify(detail)).toBe(true);
    const types = detail.sessions[0].ticketTypes as {
      name: string;
      priceMinor: number;
      quantityTotal: number;
    }[];
    const got = new Map(types.map((t) => [t.name, t]));
    const front = got.get(`${area} front rows`);
    expect(front, JSON.stringify(types)).toBeTruthy();
    expect(front!.priceMinor).toBe(123_400);
    const whole = got.get(area2) ?? got.get(`${area2} area`);
    expect(whole, JSON.stringify(types)).toBeTruthy();
    expect(whole!.priceMinor).toBe(77_700);
    // The rest of the first area keeps its kind's price; the second area's kind has no seats left.
    const firstKind = [...kindPrice.keys()][0];
    expect(got.get(firstKind)?.priceMinor, JSON.stringify(types)).toBe(
      kindPrice.get(firstKind)! * 100,
    );
    for (const [name, price] of kindPrice) {
      if (got.has(name)) expect(got.get(name)!.priceMinor, name).toBe(price * 100);
    }
    // Stalls rest (with the Balcony seats moved onto it), Stalls front rows, Dress circle area.
    expect(types.length, JSON.stringify(types)).toBe(3);
    expect(
      types.some((t) => t.priceMinor === 99_900),
      JSON.stringify(types),
    ).toBe(false);
    expect(types.reduce((n, t) => n + t.quantityTotal, 0)).toBe(800);
    expect(front!.quantityTotal).toBeGreaterThan(0);
    expect(got.get(firstKind)!.quantityTotal).toBeGreaterThan(0);
  });

  test('6: a stadium is set up as a stadium, and an area left off sale is closed for the event', async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const stamp = Date.now();
    const shots = process.env.SEATING_REVIEW_DIR;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${ORGANIZER}/organizer/events/new`, { waitUntil: 'networkidle' });
    await page.getByRole('radio', { name: 'Concert or live music' }).check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Event title').fill(`Stadium Seating ${stamp}`);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('radio', { name: 'New venue' }).click();
    await page.locator('#vname').fill(`Shape Check Stadium ${stamp}`);
    await page.locator('#vcity').fill('Boise');
    await page.locator('#vcap').fill('1500');
    const start = page
      .getByRole('group', { name: 'Performance 1' })
      .getByRole('group', { name: 'Starts at' });
    await start.getByLabel('Date').fill(dayAfter(150));
    await start.getByLabel('Time').selectOption('18:00');
    await page.getByRole('button', { name: '+2h' }).click();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('radio', { name: 'Reserved seating' }).check();

    // Every shape is offered, and the stadium's own name picked Stadium.
    const shapes = page.getByTestId('room-shapes');
    for (const key of ['ROWS', 'PROSCENIUM', 'AUDITORIUM', 'ARENA', 'STADIUM', 'IN_THE_ROUND'])
      await expect(shapes.getByTestId(`room-shape-${key}`)).toBeVisible();
    await expect(page.getByTestId('room-shape-STADIUM')).toHaveAttribute('aria-checked', 'true');
    const setup = page.getByTestId('template-seating');
    await expect(setup).toBeVisible({ timeout: 20_000 });

    // Leave the first area off sale, from the list (the map does the same with a click).
    const areas = page.getByTestId('area-list');
    const first = areas.getByRole('checkbox').last();
    const areaName = (await first.locator('xpath=..').innerText()).trim();
    await first.uncheck();
    await expect(page.getByTestId(`area-${areaName}`)).toHaveAttribute('data-on-sale', 'false');
    const prices = setup.locator('input[id^="ts-price-"]');
    for (let i = 0; i < (await prices.count()); i++)
      await prices.nth(i).fill(String(500 + i * 100));
    if (shots) await page.screenshot({ path: `${shots}/stadium-setup-1440.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    if (shots) await page.screenshot({ path: `${shots}/stadium-setup-390.png`, fullPage: true });
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.getByRole('button', { name: 'Next: check and edit the seats' }).click();

    // The designer, over the wizard: nothing marked accessible by the system.
    const designer = page.getByTestId('wizard-designer');
    await expect(designer.getByTestId('seat-grid')).toBeVisible({ timeout: 60_000 });
    await expect(designer.getByTestId('total-accessible')).toHaveText('0');
    const count = async (id: string) =>
      Number(((await designer.getByTestId(`total-${id}`).textContent()) ?? '').replace(/,/g, ''));
    const bookable0 = await count('bookable');

    // The organizer picks one wheelchair space and the companion seat beside it.
    const seatsShown = designer
      .getByTestId('seat-grid')
      .locator('[data-seat]:not([data-kind="GAP"])');
    await seatsShown.nth(0).click();
    await designer.getByRole('button', { name: 'Wheelchair space' }).click();
    await seatsShown.nth(0).click();
    await seatsShown.nth(1).click();
    await designer.getByRole('button', { name: 'Companion seat' }).click();
    await expect(designer.getByTestId('total-accessible')).toHaveText('2');

    // Back to the event and in again: the organizer's marks are kept, not rebuilt.
    await designer.getByRole('button', { name: 'Back to the event' }).click();
    await expect(designer).toBeHidden();
    await page.getByRole('button', { name: 'Next: check and edit the seats' }).click();
    await expect(designer.getByTestId('seat-grid')).toBeVisible({ timeout: 60_000 });
    await expect(designer.getByTestId('total-accessible')).toHaveText('2');
    expect(await count('bookable')).toBe(bookable0);

    // A price changed in the box is written into the edited draft: marks and seats stay.
    await designer.getByRole('button', { name: 'Back to the event' }).click();
    await prices.nth(0).fill('550');
    await page.getByRole('button', { name: 'Next: check and edit the seats' }).click();
    await expect(designer.getByTestId('seat-grid')).toBeVisible({ timeout: 60_000 });
    await expect(designer.getByTestId('total-accessible')).toHaveText('2');
    expect(await count('bookable')).toBe(bookable0);

    // A new room size would rebuild the seats: the organizer is asked first, and No keeps them.
    await designer.getByRole('button', { name: 'Back to the event' }).click();
    await page.getByRole('radio', { name: /\(fewer\)/ }).check();
    await page.getByRole('button', { name: 'Next: check and edit the seats' }).click();
    const ask = page.getByRole('dialog', { name: 'Start the seats again?' });
    await expect(ask).toBeVisible();
    await ask.getByRole('button', { name: 'Keep my changes' }).click();
    await expect(ask).toBeHidden();
    await expect(designer).toBeHidden();
    await page.getByRole('radio', { name: /^Exactly/ }).check();
    await page.getByRole('button', { name: 'Next: check and edit the seats' }).click();
    await expect(designer.getByTestId('seat-grid')).toBeVisible({ timeout: 60_000 });
    await expect(designer.getByTestId('total-accessible')).toHaveText('2');
    expect(await count('bookable')).toBe(bookable0);

    /*
      Every essential control of the embedded designer can be reached and pressed at desktop,
      tablet and phone widths: a trial click fails if it is hidden, off-screen or covered.
    */
    const reach = async (all: import('@playwright/test').Locator, what: string, w: number) => {
      /* Some controls exist twice (side panel and phone bar); the one shown at this width counts. */
      const control = all.filter({ visible: true }).first();
      await control.scrollIntoViewIfNeeded();
      await expect(control, `${what} at ${w}px`).toBeVisible();
      await control.click({ trial: true });
    };
    for (const w of [1440, 1024, 768, 390]) {
      await page.setViewportSize({ width: w, height: w === 390 ? 844 : w === 1440 ? 900 : 1024 });
      await designer.evaluate((el) => el.scrollTo(0, 0));
      if (shots) await page.screenshot({ path: `${shots}/designer-${w}.png` });
      await reach(designer.getByRole('button', { name: 'Back to the event' }), 'Back', w);
      await reach(designer.getByRole('button', { name: 'Save draft' }).first(), 'Save draft', w);
      await reach(designer.getByTestId('designer-publish'), 'Publish', w);
      await reach(designer.locator('#block-pick'), 'Block picker', w);
      await reach(designer.getByRole('button', { name: 'Add a block' }), 'Add a block', w);
      const blockTab = designer.getByRole('tab', { name: /^Block/ });
      await reach(blockTab, 'Block tab', w);
      await blockTab.click();
      await reach(designer.getByRole('button', { name: 'Remove this block' }), 'Remove block', w);
      await reach(seatsShown.nth(2), 'A seat', w);
      await seatsShown.nth(2).click();
      await reach(designer.getByRole('button', { name: 'Wheelchair space' }), 'Wheelchair', w);
      await reach(designer.getByRole('button', { name: 'Companion seat' }), 'Companion', w);
      await reach(
        designer.getByRole('button', { name: /Remove \(leave a gap\)/ }),
        'Remove seat',
        w,
      );
      await reach(designer.locator('#add-seats'), 'Add seats', w);
      if (shots) await page.screenshot({ path: `${shots}/designer-${w}-seat.png` });
      await seatsShown.nth(2).scrollIntoViewIfNeeded();
      await seatsShown.nth(2).click();
      const sideways = await designer.evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(sideways, `designer scrolls sideways at ${w}px`).toBeLessThanOrEqual(0);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(designer.getByTestId('total-accessible')).toHaveText('2');
    await seatsShown.nth(1).scrollIntoViewIfNeeded();
    await seatsShown.nth(1).click();

    // Seats added to the end of that row.
    await designer.locator('#add-seats').fill('3');
    await designer.getByRole('button', { name: 'Add', exact: true }).click();
    await expect.poll(() => count('bookable')).toBe(bookable0 + 3);

    // A block deleted: another block than the one holding the seats just marked.
    const pick = designer.locator('#block-pick');
    const removed = ((await pick.locator('option').nth(5).textContent()) ?? '').trim();
    await pick.selectOption({ index: 5 });
    await designer.getByRole('button', { name: 'Remove this block' }).click();
    await expect(pick.locator('option', { hasText: new RegExp(`^${removed}$`) })).toHaveCount(0);
    expect(await count('bookable')).toBeLessThan(bookable0 + 3);
    await designer.evaluate((el) => el.scrollTo(0, 0));
    if (shots)
      await page.screenshot({ path: `${shots}/stadium-designer-1440.png`, fullPage: false });

    const finalBookable = await count('bookable');
    const finalPrices = new Map<string, number>();
    for (let i = 0; i < (await prices.count()); i++) {
      const id = (await prices.nth(i).getAttribute('id'))!.replace('ts-price-', '');
      finalPrices.set(id.toLowerCase(), Number(await prices.nth(i).inputValue()) * 100);
    }
    await publishInWizardDesigner(page);
    await expect(page.getByTestId('quick-seating')).toHaveCount(0, { timeout: 60_000 });
    await expect(page.getByLabel('Seat map')).not.toHaveValue('');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Create draft event' }).click();
    await expect(page).toHaveURL(/\/organizer\/events\/(?!new$)[^/]+$/, { timeout: 60_000 });

    // What was written.
    const auth = { Authorization: `Bearer ${tokens.accessToken}` };
    const eventId = page.url().split('/').pop()!;
    const detail = await (await request.get(`${API}/events/${eventId}`, { headers: auth })).json();
    const session = detail.sessions[0] as { id: string; seatMapId: string };
    const editor = await (
      await request.get(`${API}/seat-layouts/${session.seatMapId}/editor`, { headers: auth })
    ).json();
    const kinds = (editor.document.sections as { name: string; rows: { kinds: string }[] }[])
      .flatMap((sec) => sec.rows.map((r) => r.kinds))
      .join('');
    // Exactly the one wheelchair space and one companion seat the organizer chose.
    expect([...kinds].filter((k) => k === 'W').length).toBe(1);
    expect([...kinds].filter((k) => k === 'C').length).toBe(1);
    const names = (editor.document.sections as { name: string }[]).map((x) => x.name);
    expect(names).not.toContain(removed);
    // The published seats are the designer's count, and each kind of area has the box's price.
    expect([...kinds].filter((k) => k !== 'G' && k !== 'H').length).toBe(finalBookable);
    const cats = editor.document.categories as { name: string; priceMinor: number }[];
    expect(cats.map((c) => [c.name.toLowerCase(), c.priceMinor]).sort()).toEqual(
      [...finalPrices.entries()].sort(),
    );

    // The area left off sale is closed on the event's date; every other area is on sale.
    const res = await request.get(
      `${API}/events/${eventId}/seat-availability?sessionId=${session.id}`,
      { headers: auth },
    );
    const availability = await res.json();
    expect(res.ok(), JSON.stringify(availability).slice(0, 300)).toBe(true);
    const sections = availability.sections as {
      name: string;
      physical: number;
      onSale: number;
      closed: number;
    }[];
    // The deleted block is another one, so the closing is always proven here.
    expect(removed).not.toBe(areaName);
    const left = sections.find((x) => x.name === areaName)!;
    expect(left.physical).toBeGreaterThan(0);
    expect(left).toMatchObject({ onSale: 0, closed: left.physical });
    expect(sections.filter((x) => x.name !== areaName).every((x) => x.closed === 0)).toBe(true);
  });

  test('5: New space reuses the venue, and the empty space sets up its seats in one box', async ({
    page,
  }) => {
    /*
      "New space" used to open on "Create a new venue for it", so a second hall in a building
      the organizer had already described meant typing the address again.
    */
    await page.goto(`${ORGANIZER}/organizer/spaces/new`);
    const venue = page.locator('#venueId');
    await expect(venue).not.toHaveValue('');
    await expect(page.getByText('A new venue is created for this space')).toHaveCount(0);

    await page.getByTestId('kind-SEATED_HALL').click();
    await page.locator('#space-name').fill(`Studio ${Date.now()}`);
    await page.locator('#space-capacity').fill('120');
    await page.getByRole('button', { name: 'Create space' }).click();
    await page.waitForURL(/\/organizer\/spaces\/[^/]+$/);

    /* The hall has its name already, so the box does not ask for one. */
    const box = page.getByTestId('quick-seating');
    await expect(box).toBeVisible();
    await expect(page.locator('#qs-hall')).toHaveCount(0);
    await expect(page.locator('#qs-seats')).toHaveValue('120');
    await page.locator('#qs-price0').fill('300');
    await page.locator('#qs-numbering').selectOption('right');
    await expect(box.getByRole('img', { name: /Seat map preview/ })).toHaveAttribute(
      'aria-label',
      /120 seats in all/,
    );
    await page.getByRole('button', { name: 'Next: check and edit the seats' }).click();
    // The draft opens in the designer; publishing there returns to the space.
    await page.waitForURL(/\/layouts\/[^/]+\/edit$/, { timeout: 30_000 });
    await expect(page.getByTestId('seat-grid')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('total-accessible')).toHaveText('0');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page
      .getByRole('dialog', { name: /^Publish / })
      .getByRole('button', { name: /publish$/i })
      .click();
    await page.waitForURL(/\/organizer\/spaces\/[^/]+$/, { timeout: 30_000 });
    await expect(page.getByTestId('layout-1')).toContainText(/published/i, { timeout: 30_000 });
  });
});
