import { test, expect, type APIRequestContext } from '@playwright/test';
import { CUSTOMER, API, apiLogin, seedBrowserAuth } from './helpers';

const CUSTOMER1 = 'customer1@eticketsgo.test';
const CUSTOMER2 = 'customer2@eticketsgo.test';
const authed = (t: string) => ({ authorization: `Bearer ${t}` });

async function ticketsOf(request: APIRequestContext, token: string) {
  return (await request.get(`${API}/tickets`, { headers: authed(token) })).json();
}
async function providerConfigured(request: APIRequestContext, token: string): Promise<boolean> {
  const res = await (
    await request.get(`${API}/wallet/providers`, { headers: authed(token) })
  ).json();
  return (res.providers ?? []).some((p: { status: string }) => p.status === 'configured');
}

/**
 * Wallet-pass drill. The two tests are env-exclusive: the first runs when NO provider is
 * configured (default: fail closed, no UI), the second when signing credentials ARE configured.
 */
test('wallet passes: not configured -> refused, no wallet UI', async ({ page, request }) => {
  const tokens = await apiLogin(request, CUSTOMER1);
  const token = tokens.accessToken;
  test.skip(
    await providerConfigured(request, token),
    'A wallet provider is configured - see the configured test.',
  );

  const tickets = await ticketsOf(request, token);
  const active = tickets.find((t: { status: string }) => t.status === 'ACTIVE');
  expect(active, 'customer1 has an active ticket').toBeTruthy();

  for (const provider of ['apple', 'google']) {
    const res = await request.get(`${API}/wallet/tickets/${active.id}/${provider}`, {
      headers: authed(token),
    });
    expect(res.status()).toBe(404);
  }

  // Browser: the ticket page shows NO wallet actions.
  await seedBrowserAuth(page.context(), tokens);
  await page.goto(`${CUSTOMER}/account/tickets/${active.id}`);
  await expect(page.getByText(/Holder:|Add to calendar/).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('region', { name: 'Wallet passes' })).toHaveCount(0);
});

test('wallet passes: configured -> signed pass for the owner, refused for others and refunded', async ({
  request,
}) => {
  const tokens = await apiLogin(request, CUSTOMER1);
  const token = tokens.accessToken;
  test.skip(
    !(await providerConfigured(request, token)),
    'No wallet provider configured - configured test not applicable.',
  );

  const tickets = await ticketsOf(request, token);
  const active = tickets.find((t: { status: string }) => t.status === 'ACTIVE');
  const refunded = tickets.find((t: { status: string }) => t.status === 'REFUNDED');
  expect(active).toBeTruthy();

  const providers = (await (await request.get(`${API}/wallet/providers`)).json()).providers as {
    provider: string;
    status: string;
  }[];
  const on = (name: string) => providers.find((p) => p.provider === name)?.status === 'configured';

  if (on('apple')) {
    const res = await request.get(`${API}/wallet/tickets/${active.id}/apple`, {
      headers: authed(token),
    });
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('application/vnd.apple.pkpass');
  }
  if (on('google')) {
    const res = await request.get(`${API}/wallet/tickets/${active.id}/google`, {
      headers: authed(token),
    });
    expect(res.status()).toBe(200);
    expect((await res.json()).saveUrl).toMatch(/^https:\/\/pay\.google\.com\/gp\/v\/save\//);
  }

  if (refunded) {
    const bad = await request.get(`${API}/wallet/tickets/${refunded.id}/google`, {
      headers: authed(token),
    });
    expect(bad.status()).toBe(409);
  }

  const other = (await apiLogin(request, CUSTOMER2)).accessToken;
  const forbidden = await request.get(`${API}/wallet/tickets/${active.id}/google`, {
    headers: authed(other),
  });
  expect(forbidden.status()).toBe(403);
});
