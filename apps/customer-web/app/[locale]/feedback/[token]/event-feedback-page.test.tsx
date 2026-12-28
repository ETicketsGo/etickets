// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { DEFAULT_LOCALE, messagesFor } from '@eticketsgo/i18n';

/*
  The page behind the 1-5 links in a "How was it?" email. What must hold: opening it records
  nothing (mail scanners open every link), the rating in the link only preselects the stars,
  Send records it once, a used link says so, and a bad link says so.
*/

vi.mock('next/navigation', () => ({
  usePathname: () => '/feedback/tok',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams('rating=4'),
  useParams: () => ({ token: 'tok' }),
  notFound: vi.fn(),
  redirect: vi.fn(),
  permanentRedirect: vi.fn(),
}));

const { default: EventFeedbackPage } = await import('./page');
const { Providers } = await import('@/app/providers');

let routes: Record<string, { status: number; body: unknown }> = {};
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
  routes = {};
  calls.length = 0;
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const p = new URL(url).pathname.replace(/^\/api/, '');
      const method = (init.method ?? 'GET').toUpperCase();
      calls.push({ method, path: p });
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
          <EventFeedbackPage />
        </Providers>
      </NextIntlClientProvider>,
    );
  });
  await flush();
  await flush();
}

const preview = {
  event: { id: 'ev-1', title: 'Jazz Night', slug: 'jazz-night' },
  organization: { id: 'org-1', name: 'Lotus Hall', slug: 'lotus-hall' },
  answered: false,
};

const sendButton = () =>
  host!.querySelector<HTMLButtonElement>('[data-testid="event-feedback-send"]')!;

describe('the event rating page', () => {
  it('preselects the rating from the link and records nothing on opening', async () => {
    routes['GET /public/event-feedback/tok'] = { status: 200, body: preview };
    await mount();
    expect(host!.textContent).toContain('How was Jazz Night?');
    expect(host!.textContent).toContain('shown on the event page with your name');
    const pressed = host!.querySelectorAll(
      '[data-testid="event-feedback-stars"] [aria-pressed="true"]',
    );
    expect(pressed.length).toBeGreaterThan(0);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('tells a guest the answer is not published and never says their name shows', async () => {
    routes['GET /public/event-feedback/tok'] = {
      status: 200,
      body: { ...preview, publicReview: false },
    };
    await mount();
    expect(host!.textContent).toContain('not published');
    expect(host!.textContent).not.toContain('with your name');
  });

  it('records the rating once on Send, then offers to follow the organizer', async () => {
    routes['GET /public/event-feedback/tok'] = { status: 200, body: preview };
    routes['POST /public/event-feedback/tok'] = {
      status: 201,
      body: { ...preview, answered: true, rating: 4 },
    };
    await mount();
    await act(async () => sendButton().click());
    await flush();
    const posts = calls.filter(
      (c) => c.method === 'POST' && c.path === '/public/event-feedback/tok',
    );
    expect(posts).toHaveLength(1);
    expect(host!.querySelector('[data-testid="event-feedback-done"]')).not.toBeNull();
    expect(host!.textContent).toContain('You gave Jazz Night 4 out of 5.');
    expect(host!.querySelector('[data-testid="event-feedback-follow"]')!.textContent).toContain(
      'Lotus Hall',
    );
  });

  it('says the rating is already in when the link was used', async () => {
    routes['GET /public/event-feedback/tok'] = {
      status: 200,
      body: { ...preview, answered: true },
    };
    await mount();
    expect(host!.querySelector('[data-testid="event-feedback-answered"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="event-feedback-send"]')).toBeNull();
  });

  it('treats a link used in another tab meanwhile as already answered', async () => {
    routes['GET /public/event-feedback/tok'] = { status: 200, body: preview };
    routes['POST /public/event-feedback/tok'] = {
      status: 409,
      body: { code: 'CONFLICT', message: 'This link was already used.' },
    };
    await mount();
    await act(async () => sendButton().click());
    await flush();
    expect(host!.querySelector('[data-testid="event-feedback-answered"]')).not.toBeNull();
  });

  it('says plainly when the link does not verify', async () => {
    routes['GET /public/event-feedback/tok'] = {
      status: 400,
      body: { code: 'VALIDATION_FAILED', message: 'This link is not valid.' },
    };
    await mount();
    expect(host!.querySelector('[data-testid="event-feedback-invalid"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="event-feedback-send"]')).toBeNull();
  });
});
