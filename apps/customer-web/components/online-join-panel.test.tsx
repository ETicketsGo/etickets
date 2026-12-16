// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { DEFAULT_LOCALE, messagesFor } from '@eticketsgo/i18n';
import { OnlineJoinPanel } from './online-join-panel';

/*
  "Join online" on a holder's booking. The API decides who is entitled; this draws what it is
  given, nothing for null, and opens the meeting with no opener and no referrer.
*/

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
});

async function mount(access: Parameters<typeof OnlineJoinPanel>[0]['access']) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <NextIntlClientProvider locale={DEFAULT_LOCALE} messages={messagesFor(DEFAULT_LOCALE)}>
        <OnlineJoinPanel access={access} />
      </NextIntlClientProvider>,
    );
  });
}

describe('OnlineJoinPanel', () => {
  it('draws nothing without a link', async () => {
    await mount(null);
    expect(host!.innerHTML).toBe('');
    await act(async () => root!.unmount());
    root = null;
    await mount(undefined);
    expect(host!.innerHTML).toBe('');
  });

  it('opens the link safely and shows the instructions as text', async () => {
    await mount({
      joinUrl: 'https://meet.example.org/j/1',
      instructions: 'Passcode <b>4821</b>',
    });
    const a = host!.querySelector<HTMLAnchorElement>('[data-testid="online-join-link"]')!;
    expect(a.href).toBe('https://meet.example.org/j/1');
    expect(a.target).toBe('_blank');
    expect(a.rel).toBe('noopener noreferrer');
    expect(host!.textContent).toContain('Passcode <b>4821</b>');
    expect(host!.querySelector('b')).toBeNull();
    expect(host!.textContent).toContain('Join online');
  });
});
