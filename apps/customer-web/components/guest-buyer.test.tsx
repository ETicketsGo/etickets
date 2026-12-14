// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { DEFAULT_LOCALE, messagesFor } from '@eticketsgo/i18n';
import { GUEST_CHOICES_VERSION } from '@eticketsgo/shared-types';

/*
  The optional email boxes at guest checkout. What must hold (owner decision 2026-12-14):
  both start unticked, neither is needed to buy, each is its own choice, the organizer box names
  the organizer, nothing is kept unless a box is ticked, and a signed-in buyer sees none.
*/

vi.mock('next/navigation', () => ({
  usePathname: () => '/events/jazz',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  notFound: vi.fn(),
  redirect: vi.fn(),
  permanentRedirect: vi.fn(),
}));

const { GuestBuyerFields, useGuestBuyer } = await import('./guest-buyer');
const { forgetGuestChoices, guestChoicesFor, rememberGuestChoices } =
  await import('@/lib/guest-session');
type State = ReturnType<typeof useGuestBuyer>;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => localStorage.clear());

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
});

let latest: State | null = null;
function Harness({
  organizerName,
  variant,
}: {
  organizerName?: string;
  variant?: 'guest' | 'account';
}) {
  const state = useGuestBuyer(null);
  latest = state;
  return <GuestBuyerFields state={state} variant={variant} organizerName={organizerName} />;
}

async function mount(props: { organizerName?: string; variant?: 'guest' | 'account' } = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <NextIntlClientProvider locale={DEFAULT_LOCALE} messages={messagesFor(DEFAULT_LOCALE)}>
        <Harness {...props} />
      </NextIntlClientProvider>,
    );
  });
  await act(async () => new Promise((r) => setTimeout(r, 0)));
}

const box = (id: string) =>
  document.querySelector<HTMLInputElement>(`[data-testid="guest-choice-${id}"]`);

describe('optional email choices at guest checkout', () => {
  it('shows both boxes unticked, apart from the terms, naming the organizer', async () => {
    await mount({ organizerName: 'Treasure Valley Arts' });
    expect(box('feedback')!.checked).toBe(false);
    expect(box('organizer')!.checked).toBe(false);
    const text = host!.textContent ?? '';
    expect(text).toContain('Email me once after the event to ask how it was.');
    expect(text).toContain('Email me about new events from Treasure Valley Arts.');
    expect(text).toContain('Your tickets, receipts and any changes to the event are emailed');
    // Nothing ticked means nothing to keep: buying needs neither box.
    expect(latest!.choices()).toBeNull();
    expect(host!.querySelector('input[type="checkbox"][required]')).toBeNull();
  });

  it('keeps each choice on its own, with the version and language of the words shown', async () => {
    await mount({ organizerName: 'Treasure Valley Arts' });
    await act(async () => box('feedback')!.click());
    expect(box('feedback')!.checked).toBe(true);
    expect(box('organizer')!.checked).toBe(false);
    expect(latest!.choices()).toEqual({
      feedbackRequests: true,
      organizerUpdates: false,
      wordingVersion: GUEST_CHOICES_VERSION,
      locale: DEFAULT_LOCALE,
    });
  });

  it('does not offer the organizer box when it cannot name the organizer', async () => {
    await mount({});
    expect(box('feedback')).not.toBeNull();
    expect(box('organizer')).toBeNull();
  });

  it('shows no boxes to a signed-in buyer filling in missing details', async () => {
    await mount({ organizerName: 'Treasure Valley Arts', variant: 'account' });
    expect(box('feedback')).toBeNull();
    expect(box('organizer')).toBeNull();
  });
});

describe('the choices kept until the booking is confirmed', () => {
  const ticked = {
    feedbackRequests: true,
    organizerUpdates: false,
    wordingVersion: GUEST_CHOICES_VERSION,
    locale: 'en',
  };

  it('keeps ticked boxes per booking, and forgets them once sent', () => {
    rememberGuestChoices('bk_1', ticked);
    expect(guestChoicesFor('bk_1')).toEqual(ticked);
    expect(guestChoicesFor('bk_2')).toBeNull();
    forgetGuestChoices('bk_1');
    expect(guestChoicesFor('bk_1')).toBeNull();
  });

  it('keeps nothing when no box was ticked', () => {
    rememberGuestChoices('bk_1', { ...ticked, feedbackRequests: false });
    expect(localStorage.getItem('etg_guest_choices')).toBeNull();
    expect(guestChoicesFor('bk_1')).toBeNull();
  });
});
