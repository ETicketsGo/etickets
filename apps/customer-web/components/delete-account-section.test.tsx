// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { DEFAULT_LOCALE, messagesFor } from '@eticketsgo/i18n';

/*
  "Delete your account" on the account page. What must hold: deleting is always offered to a
  signed-in person (the leaving questions are optional and switched separately), deleting sends
  the reason and comment the person gave only after they typed the confirmation word, and
  skipping the questions is still one click to delete.
*/

vi.mock('next/navigation', () => ({
  usePathname: () => '/account/profile',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  notFound: vi.fn(),
  redirect: vi.fn(),
  permanentRedirect: vi.fn(),
}));

const { DeleteAccountSection } = await import('./delete-account-section');
const { Providers } = await import('@/app/providers');

let routes: Record<string, { status: number; body: unknown }> = {};
const calls: { method: string; path: string; body?: string }[] = [];

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});

beforeEach(() => {
  routes = {};
  calls.length = 0;
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const p = new URL(url).pathname.replace(/^\/api/, '');
      const method = (init.method ?? 'GET').toUpperCase();
      calls.push({ method, path: p, body: init.body as string | undefined });
      const reply = routes[`${method} ${p}`] ?? { status: 404, body: {} };
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    }),
  );
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  vi.unstubAllGlobals();
});

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));

async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <NextIntlClientProvider locale={DEFAULT_LOCALE} messages={messagesFor(DEFAULT_LOCALE)}>
        <Providers>
          <DeleteAccountSection />
        </Providers>
      </NextIntlClientProvider>,
    );
  });
  await flush();
  await flush();
}

function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

const options = (enabled: boolean) => ({
  enabled,
  accountDeletionReasons: ['NOT_USING', 'PRIVACY', 'OTHER'],
  eventChangeReasons: [],
  eventChangeActions: [],
});

describe('delete your account', () => {
  const openDialog = () =>
    act(async () =>
      document.querySelector<HTMLButtonElement>('[data-testid="delete-account-open"]')!.click(),
    );
  const confirmButton = () =>
    document.querySelector<HTMLButtonElement>('[data-testid="delete-account-confirm"]')!;
  const deletes = () => calls.filter((c) => c.method === 'DELETE' && c.path === '/users/me');

  it('still offers deletion, with no questions, while the leaving questions are switched off', async () => {
    routes['GET /feedback/exit-options'] = { status: 200, body: options(false) };
    routes['DELETE /users/me'] = { status: 200, body: { status: 'DELETED' } };
    await mount();
    expect(document.querySelector('[data-testid="delete-account"]')).not.toBeNull();
    await openDialog();
    expect(document.querySelector('input[type="radio"]')).toBeNull();
    expect(document.querySelector('#delete-comment')).toBeNull();
    await act(async () => type(document.querySelector('#delete-confirm')!, 'DELETE'));
    await act(async () => confirmButton().click());
    await flush();
    expect(deletes()).toHaveLength(1);
    expect(JSON.parse(deletes()[0]!.body!)).toEqual({});
  });

  it('still offers deletion when the questions check fails', async () => {
    routes['GET /feedback/exit-options'] = { status: 500, body: {} };
    await mount();
    expect(document.querySelector('[data-testid="delete-account-open"]')).not.toBeNull();
  });

  it('skipping the questions is one click: no reason, no comment, same request', async () => {
    routes['GET /feedback/exit-options'] = { status: 200, body: options(true) };
    routes['DELETE /users/me'] = { status: 200, body: { status: 'DELETED' } };
    await mount();
    await openDialog();
    expect(document.querySelector('input[type="radio"]')).not.toBeNull();
    await act(async () => type(document.querySelector('#delete-confirm')!, 'DELETE'));
    expect(confirmButton().disabled).toBe(false);
    await act(async () => confirmButton().click());
    await flush();
    expect(deletes()).toHaveLength(1);
    expect(JSON.parse(deletes()[0]!.body!)).toEqual({});
  });

  it('sends the reason and comment once the confirmation word is typed', async () => {
    routes['GET /feedback/exit-options'] = { status: 200, body: options(true) };
    routes['DELETE /users/me'] = { status: 200, body: { status: 'DELETED' } };
    await mount();
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-testid="delete-account-open"]')!.click(),
    );
    const confirm = () =>
      document.querySelector<HTMLButtonElement>('[data-testid="delete-account-confirm"]')!;
    expect(confirm().disabled).toBe(true);
    expect(document.body.textContent).toContain('Privacy concerns');
    expect(document.body.textContent).toContain('stored without your name');
    await act(async () =>
      document.querySelector<HTMLInputElement>('input[type="radio"][value="PRIVACY"]')!.click(),
    );
    await act(async () => type(document.querySelector('#delete-comment')!, 'Too much data'));
    await act(async () => type(document.querySelector('#delete-confirm')!, 'DELETE'));
    expect(confirm().disabled).toBe(false);
    await act(async () => confirm().click());
    await flush();
    const del = calls.filter((c) => c.method === 'DELETE' && c.path === '/users/me');
    expect(del).toHaveLength(1);
    expect(JSON.parse(del[0]!.body!)).toEqual({ reason: 'PRIVACY', comment: 'Too much data' });
  });
});
