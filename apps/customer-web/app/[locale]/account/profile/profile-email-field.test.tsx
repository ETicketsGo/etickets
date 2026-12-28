// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { DEFAULT_LOCALE, messagesFor } from '@eticketsgo/i18n';

vi.mock('next/navigation', () => ({
  usePathname: () => '/account/profile',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  notFound: vi.fn(),
  redirect: vi.fn(),
  permanentRedirect: vi.fn(),
}));

const { default: ProfilePage } = await import('./page');
const { Providers } = await import('@/app/providers');

let meBody: Record<string, unknown> = {};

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
  localStorage.clear();
  localStorage.setItem('etg_access', 'test-access-token');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const p = new URL(url).pathname.replace(/^\/api/, '');
      const body = p === '/auth/me' ? meBody : {};
      return new Response(JSON.stringify(body), { status: 200 });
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

async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) {
    await act(async () => new Promise((r) => setTimeout(r, 10)));
  }
  expect(check()).toBe(true);
}

async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <NextIntlClientProvider locale={DEFAULT_LOCALE} messages={messagesFor(DEFAULT_LOCALE)}>
        <Providers>
          <ProfilePage />
        </Providers>
      </NextIntlClientProvider>,
    );
  });
}

const base = { id: 'u1', fullName: 'Asha Rao', roles: [], phone: '+15550100', phoneVerified: true };

describe('Profile email field', () => {
  it('shows the disabled email for an account that has one', async () => {
    meBody = { ...base, email: 'asha@example.test' };
    await mount();
    await until(() => host!.querySelector('#name') !== null);
    const email = host!.querySelector<HTMLInputElement>('#email');
    expect(email).not.toBeNull();
    expect(email!.disabled).toBe(true);
    expect(email!.value).toBe('asha@example.test');
  });

  it('draws no empty email field for a phone-only account', async () => {
    meBody = { ...base, email: null };
    await mount();
    await until(() => host!.querySelector('#name') !== null);
    expect(host!.querySelector('#email')).toBeNull();
  });
});
