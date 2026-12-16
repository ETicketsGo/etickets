// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { DEFAULT_LOCALE, messagesFor } from '@eticketsgo/i18n';

/*
  "Download your data" on the account page: one button that fetches GET /users/me/data-export
  and hands the browser the file; a refusal (three an hour) shows the API's own message.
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

const { DownloadMyDataSection } = await import('./download-my-data-section');
const { Providers } = await import('@/app/providers');

let reply: { status: number; body: string; headers?: Record<string, string> } = {
  status: 200,
  body: '{}',
};
const calls: { method: string; path: string }[] = [];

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
  calls.length = 0;
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({
        method: (init.method ?? 'GET').toUpperCase(),
        path: new URL(url).pathname.replace(/^\/api/, ''),
      });
      return new Response(reply.body, { status: reply.status, headers: reply.headers });
    }),
  );
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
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
          <DownloadMyDataSection />
        </Providers>
      </NextIntlClientProvider>,
    );
  });
  await flush();
}

const click = () =>
  act(async () =>
    document.querySelector<HTMLButtonElement>('[data-testid="download-my-data-button"]')!.click(),
  );

describe('download your data', () => {
  it('fetches the export and saves it under the server file name', async () => {
    reply = {
      status: 200,
      body: '{"profile":{}}',
      headers: {
        'content-disposition': 'attachment; filename="eticketsgo-my-data-2026-12-15.json"',
      },
    };
    const clicked: string[] = [];
    const realClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      clicked.push(this.download);
    };
    try {
      await mount();
      expect(document.querySelector('#your-data')).not.toBeNull();
      await click();
      await flush();
      await flush();
    } finally {
      HTMLAnchorElement.prototype.click = realClick;
    }
    expect(calls.filter((c) => c.path === '/users/me/data-export')).toEqual([
      { method: 'GET', path: '/users/me/data-export' },
    ]);
    expect(clicked).toEqual(['eticketsgo-my-data-2026-12-15.json']);
    expect(document.querySelector('[role="status"]')?.textContent).toMatch(/downloaded/);
  });

  it('shows the API message when the hourly limit is reached', async () => {
    reply = {
      status: 429,
      body: JSON.stringify({
        code: 'RATE_LIMITED',
        message: 'You can download your data 3 times an hour. Please try again later.',
      }),
    };
    await mount();
    await click();
    await flush();
    await flush();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('3 times an hour');
  });
});
