import { test, expect, type APIRequestContext } from '@playwright/test';
import { API, NEW_ACCOUNT_PASSWORD, apiLogin, uniqueEmail } from './helpers';
import { QA_ADMIN_TOTP_SECRET, qaSignIn } from './qa-auth';

/**
 * Pay at the venue for a box sold whole, on QA.
 *
 * A pay-at-venue reservation is capped at 6 tickets. A box, table or booth the organizer sells
 * whole may be bigger (up to 10), so an order that is exactly one whole box is let through;
 * nothing else is. This runs the real booking API against a real layout:
 *   - 7 ordinary seats to pay at the venue: refused (the cap is unchanged);
 *   - half of an 8-seat box: refused (a box is never split);
 *   - the whole 8-seat box: reserved, held until the show, no payment taken;
 * then cancels the reservation and puts the organization's cash setting back as it found it.
 * Opt-in: SEATING_CASH=1, with QA_SEED_PASSWORD, QA_ADMIN_TOTP_SECRET and API_URL.
 */
const ON = process.env.SEATING_CASH === '1';
const bearer = (t: { accessToken: string }) => ({ Authorization: `Bearer ${t.accessToken}` });

async function call(
  request: APIRequestContext,
  tok: { accessToken: string },
  method: 'get' | 'post' | 'patch',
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
  tok: { accessToken: string },
  method: 'get' | 'post' | 'patch',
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

const DOC = {
  name: 'Cash box review',
  categories: [
    { key: 'std', name: 'Standard', colorHex: '#2563EB', priceMinor: 50000, priceSuggested: false },
    { key: 'box', name: 'Box', colorHex: '#7C3AED', priceMinor: 90000, priceSuggested: false },
  ],
  sections: [
    {
      name: 'Stalls',
      categoryKey: 'std',
      shape: rect(200, 230, 800, 430),
      labelX: 500,
      labelY: 330,
      tier: null,
      rotationDeg: 0,
      rows: [{ label: 'A', kinds: 'S'.repeat(10), firstCol: 0 }],
    },
    {
      name: 'Boxes',
      categoryKey: 'box',
      shape: rect(30, 230, 180, 640),
      labelX: 105,
      labelY: 430,
      tier: null,
      rotationDeg: 0,
      arrangement: 'BOXES',
      soldWhole: true,
      rows: [
        { label: 'Box 1', kinds: 'S'.repeat(8), firstCol: 0 },
        { label: 'Box 2', kinds: 'SSSS', firstCol: 0 },
      ],
    },
  ],
  zones: [],
  landmarks: [],
};

test.describe('pay at the venue for a whole box', () => {
  test.skip(!ON, 'set SEATING_CASH=1 (and the QA_* variables)');
  test.setTimeout(5 * 60_000);

  test('the cap holds for seats, a box is reserved whole, and the setting is restored', async ({
    request,
  }) => {
    const owner = await apiLogin(
      request,
      'owner@eticketsgo.test',
      process.env.QA_SEED_PASSWORD ?? '',
    );
    const orgs = await must(request, owner, 'get', '/organizations');
    const orgId = (Array.isArray(orgs) ? orgs : orgs.data)[0].id as string;
    const before = Boolean(
      (await must(request, owner, 'get', `/organizations/${orgId}`)).cashPaymentsEnabled,
    );
    const run = new Date().toISOString().slice(5, 16).replace(/[-:T]/g, '');
    console.log(`QA names: "Seating review Cash Box ${run}", cash was ${before ? 'on' : 'off'}`);

    let bookingId = '';
    let buyer: { accessToken: string } | null = null;
    try {
      const venue = await must(request, owner, 'post', '/venues', {
        organizationId: orgId,
        name: `Seating review Cash Box ${run}`,
        capacity: 100,
        city: 'Hyderabad',
        country: 'India',
        region: 'Telangana',
        timezone: 'Asia/Kolkata',
      });
      const space = await must(request, owner, 'post', `/venues/${venue.id}/spaces`, {
        name: `Seating review Cash hall ${run}`,
        capacity: 50,
        kind: 'ARENA',
      });
      const draft = await must(request, owner, 'post', `/screens/${space.id}/seat-layouts`, {
        template: 'PROSCENIUM',
        basePriceMinor: 50000,
        name: 'Cash box review',
        rows: 1,
        seatsPerRow: 1,
      });
      await must(request, owner, 'post', `/seat-layouts/${draft.id}/editor`, DOC);
      await must(request, owner, 'post', `/seat-layouts/${draft.id}/publish`, {});
      const event = await must(request, owner, 'post', '/events', {
        organizationId: orgId,
        title: `Seating review cash box ${run}`,
        category: 'Music',
        venueId: venue.id,
        feeMode: 'CUSTOMER_PAYS',
      });
      const start = Date.now() + 60 * 86_400_000;
      const session = await must(request, owner, 'post', `/events/${event.id}/sessions`, {
        startsAt: new Date(start).toISOString(),
        endsAt: new Date(start + 2 * 3_600_000).toISOString(),
        screenId: space.id,
        seatMapId: draft.id,
      });
      await must(request, owner, 'post', `/events/${event.id}/submit`, {});
      expect(QA_ADMIN_TOTP_SECRET, 'QA_ADMIN_TOTP_SECRET').not.toBe('');
      const admin = await qaSignIn(request, 'admin@eticketsgo.test');
      await must(request, admin, 'post', `/admin/events/${event.id}/review`, {
        decision: 'APPROVE',
      });

      // The seats, by block.
      const overview = (await request
        .get(`${API}/public/shows/${session.id}/seats`)
        .then((r) => r.json())) as any;
      const blockId = (name: string) =>
        (overview.sections as any[]).find((s) => s.name === name).id as string;
      const read = async (name: string) =>
        (await request
          .get(`${API}/public/shows/${session.id}/seats?section=${blockId(name)}`)
          .then((r) => r.json())) as any;
      const stalls = await read('Stalls');
      const boxes = await read('Boxes');
      const typeOf = (layout: any, category: string) =>
        layout.categories.find((c: any) => c.name === category).ticketTypeId as string;
      const stallSeats = stalls.sections[0].rows[0].seats.map((s: any) => s.id) as string[];
      const box1 = boxes.sections[0].rows
        .find((r: any) => r.label === 'Box 1')
        .seats.map((s: any) => s.id) as string[];
      expect(box1).toHaveLength(8);

      // Cash on, for this run only.
      await must(request, owner, 'patch', `/organizations/${orgId}/cash-payments`, {
        enabled: true,
      });

      // A fresh buyer, so no earlier reservation counts against the per-buyer limits.
      const buyerEmail = uniqueEmail('cashbox');
      await request.post(`${API}/auth/register`, {
        data: { email: buyerEmail, password: NEW_ACCOUNT_PASSWORD, fullName: 'Cash Box Buyer' },
      });
      buyer = await apiLogin(request, buyerEmail, NEW_ACCOUNT_PASSWORD);
      const cash = (ticketTypeId: string, seatIds: string[]) =>
        call(request, buyer!, 'post', '/bookings', {
          eventSessionId: session.id,
          buyerName: 'Cash Box Buyer',
          buyerEmail,
          paymentMethod: 'CASH',
          items: [{ ticketTypeId, quantity: seatIds.length, seatIds }],
        });

      // 1. Seven ordinary seats: the pay-at-venue cap is unchanged.
      const seven = await cash(typeOf(stalls, 'Standard'), stallSeats.slice(0, 7));
      expect(seven.status, JSON.stringify(seven.body).slice(0, 300)).toBe(400);
      expect(JSON.stringify(seven.body)).toMatch(/at most 6 tickets to pay at the venue/);

      // 2. Half of the 8-seat box: a box is never split.
      const half = await cash(typeOf(boxes, 'Box'), box1.slice(0, 4));
      expect(half.status, JSON.stringify(half.body).slice(0, 300)).toBe(400);
      expect(JSON.stringify(half.body)).toContain('sold as a whole');

      // 3. The whole 8-seat box: reserved to pay at the venue, held until the show.
      const whole = await cash(typeOf(boxes, 'Box'), box1);
      expect(whole.status, JSON.stringify(whole.body).slice(0, 300)).toBeLessThan(300);
      bookingId = whole.body.id;
      expect(whole.body.paymentMethod).toBe('CASH');
      expect(whole.body.status).toBe('PENDING_PAYMENT');
      expect(whole.body.payment).toBeNull();
      const held = (await read('Boxes')).sections[0].rows.find((r: any) => r.label === 'Box 1');
      expect(held.seats.every((s: any) => s.status === 'HELD')).toBe(true);

      // 4. Cancelled: the box is back on sale whole.
      await must(request, buyer, 'post', `/bookings/${bookingId}/cancel`, {});
      bookingId = '';
      const back = (await read('Boxes')).sections[0].rows.find((r: any) => r.label === 'Box 1');
      expect(back.seats.every((s: any) => s.status === 'AVAILABLE')).toBe(true);
    } finally {
      if (bookingId && buyer) await call(request, buyer, 'post', `/bookings/${bookingId}/cancel`);
      await must(request, owner, 'patch', `/organizations/${orgId}/cash-payments`, {
        enabled: before,
      });
      const after = Boolean(
        (await must(request, owner, 'get', `/organizations/${orgId}`)).cashPaymentsEnabled,
      );
      expect(after, 'cash setting restored').toBe(before);
    }
  });
});
