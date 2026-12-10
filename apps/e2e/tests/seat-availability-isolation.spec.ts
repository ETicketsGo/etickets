import { test, expect, type APIRequestContext } from '@playwright/test';
import { API, NEW_ACCOUNT_PASSWORD, apiLogin } from './helpers';

/**
 * Event seat availability must belong to the event's own organization. Another organizer
 * (made fresh, with its own organization), a buyer and an anonymous caller can
 * neither read nor change it, and a refused change leaves every seat as it was.
 * Opt-in: SEAT_AVAILABILITY=1, with QA_SEED_PASSWORD and API_URL.
 */
const ON = process.env.SEAT_AVAILABILITY === '1';
const PW = process.env.QA_SEED_PASSWORD ?? '';
type Tok = { accessToken: string } | null;

async function call(
  request: APIRequestContext,
  tok: Tok,
  method: 'get' | 'post',
  path: string,
  data?: unknown,
) {
  const headers = tok ? { Authorization: `Bearer ${tok.accessToken}` } : {};
  const res = await request[method](`${API}${path}`, { headers, data });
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
  tok: Tok,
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

test.describe('event seat availability isolation', () => {
  test.skip(!ON, 'set SEAT_AVAILABILITY=1 (and the QA_* variables)');
  test.setTimeout(5 * 60_000);

  test('another organizer, a buyer and an anonymous caller are refused; seats unchanged', async ({
    request,
  }) => {
    const owner = await apiLogin(request, 'owner@eticketsgo.test', PW);
    const buyer = await apiLogin(request, 'customer1@eticketsgo.test', PW);
    expect(owner.accessToken && buyer.accessToken, 'seed logins').toBeTruthy();
    // A second organizer with its own organization, made fresh so the check needs no seed.
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const reg = await must(request, null, 'post', '/auth/register', {
      email: `isolation_${stamp}@e2e.test`,
      password: NEW_ACCOUNT_PASSWORD,
      fullName: 'Isolation Check',
    });
    await must(request, reg, 'post', '/organizations', {
      name: `Isolation Check ${stamp}`,
      contactEmail: 'ops@example.test',
    });
    const other = await must(request, null, 'post', '/auth/refresh', {
      refreshToken: reg.refreshToken,
    });

    const orgs = await must(request, owner, 'get', '/organizations');
    const orgId = (Array.isArray(orgs) ? orgs : orgs.data)[0].id as string;
    const run = new Date().toISOString().slice(5, 16).replace(/[-:T]/g, '');
    const venue = await must(request, owner, 'post', '/venues', {
      organizationId: orgId,
      name: `Seating review Isolation Hall ${run}`,
      capacity: 800,
      city: 'Hyderabad',
      country: 'India',
      region: 'Telangana',
      timezone: 'Asia/Kolkata',
    });
    const space = await must(request, owner, 'post', `/venues/${venue.id}/spaces`, {
      name: `Isolation hall ${run}`,
      capacity: 500,
      kind: 'SEATED_HALL',
    });
    const layout = await must(request, owner, 'post', `/screens/${space.id}/seat-layouts`, {
      template: 'AUDITORIUM',
      basePriceMinor: 30000,
      name: 'Isolation AUDITORIUM',
    });
    await must(request, owner, 'post', `/seat-layouts/${layout.id}/publish`, {});
    const event = await must(request, owner, 'post', '/events', {
      organizationId: orgId,
      title: `Seating review isolation ${run}`,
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

    const read = `/events/${event.id}/seat-availability?sessionId=${session.id}`;
    const before = await must(request, owner, 'get', read);
    expect(before.totals.onSale).toBeGreaterThan(0);

    const closeAll = { action: 'CLOSE', target: { everything: true }, sessionIds: [session.id] };
    for (const [who, tok] of [
      ['another organizer', other],
      ['buyer', buyer],
      ['anonymous', null],
    ] as const) {
      const r = await call(request, tok, 'get', read);
      expect(r.status, `${who} read -> ${r.status}`).toBeGreaterThanOrEqual(400);
      expect(r.status, `${who} read must be refused, not crash`).toBeLessThan(500);
      const w = await call(request, tok, 'post', `/events/${event.id}/seat-availability`, closeAll);
      expect(w.status, `${who} change -> ${w.status}`).toBeGreaterThanOrEqual(400);
      expect(w.status, `${who} change must be refused, not crash`).toBeLessThan(500);
    }

    // The other organizer really is a different organization.
    const theirs = await call(request, other, 'get', '/organizations');
    const theirOrg = (Array.isArray(theirs.body) ? theirs.body : theirs.body?.data)?.[0]?.id;
    expect(theirOrg, 'the other organizer has its own organization').toBeTruthy();
    expect(theirOrg).not.toBe(orgId);

    const after = await must(request, owner, 'get', read);
    expect(after.totals).toEqual(before.totals);
  });
});
