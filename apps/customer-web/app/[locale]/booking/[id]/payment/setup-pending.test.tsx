// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { messagesFor } from '@eticketsgo/i18n';
import {
  RETRY_AFTER_SECONDS,
  SetupPendingNotice,
  isSetupUnconfirmed,
  useSetupPending,
} from './setup-pending';

/*
  What a buyer sees when the provider's answer about opening a payment is not known yet:
  a calm status (never "payment failed", never a claim about charges the screen cannot know),
  and a Pay button that rests for a moment instead of inviting repeated presses.
*/

let root: Root;
let host: HTMLDivElement;
let api: ReturnType<typeof useSetupPending> | null = null;

function Harness() {
  api = useSetupPending();
  return (
    <div>
      {api.shown && <SetupPendingNotice />}
      <button disabled={api.resting}>{api.resting ? `wait ${api.secondsLeft}` : 'Pay'}</button>
    </div>
  );
}

function mount(locale: 'en' | 'fr-CA') {
  act(() => {
    root.render(
      <NextIntlClientProvider locale={locale} messages={messagesFor(locale)}>
        <Harness />
      </NextIntlClientProvider>,
    );
  });
}

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe('payment set-up not yet confirmed', () => {
  it('recognises only the API code for this state', () => {
    expect(isSetupUnconfirmed({ code: 'PAYMENT_SETUP_UNCONFIRMED' })).toBe(true);
    expect(isSetupUnconfirmed({ code: 'PAYMENT_PROVIDER_UNAVAILABLE' })).toBe(false);
    expect(isSetupUnconfirmed(null)).toBe(false);
  });

  it('shows a status, not an error, and rests Pay with a countdown', () => {
    mount('en');
    const button = () => host.querySelector('button')!;
    expect(button().disabled).toBe(false);

    act(() => api!.begin());
    const notice = host.querySelector('[data-testid="setup-pending-notice"]')!;
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toMatch(/No payment window was opened/);
    expect(notice.textContent).not.toMatch(/fail|charged|declined/i);
    expect(button().disabled).toBe(true);
    expect(button().textContent).toBe(`wait ${RETRY_AFTER_SECONDS}`);

    act(() => vi.advanceTimersByTime(5_000));
    expect(button().textContent).toBe(`wait ${RETRY_AFTER_SECONDS - 5}`);

    act(() => vi.advanceTimersByTime(RETRY_AFTER_SECONDS * 1000));
    expect(button().disabled).toBe(false);
    // The explanation stays until the buyer's next attempt replaces it.
    expect(host.querySelector('[data-testid="setup-pending-notice"]')).not.toBeNull();

    act(() => api!.end());
    expect(host.querySelector('[data-testid="setup-pending-notice"]')).toBeNull();
  });

  it('has French copy, ASCII only, with the same promise', () => {
    mount('fr-CA');
    act(() => api!.begin());
    const text = host.querySelector('[data-testid="setup-pending-notice"]')!.textContent ?? '';
    expect(text).toMatch(/Aucune fenetre de paiement/);
    expect(/^[\x20-\x7E]*$/.test(text)).toBe(true);
  });
});
