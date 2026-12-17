// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { messagesFor } from '@eticketsgo/i18n';
import { ShowCancelledNotice, ShowCancelledPill } from './show-cancelled-notice';

/*
  A cancelled show on every booking view: what was cancelled, that the ticket cannot be used, and
  where the refund stands - two separate facts. Nothing at all when the API sends no cancellation
  (a show going ahead, or an older API).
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

async function mount(node: React.ReactNode, locale: 'en' | 'fr-CA' = 'en') {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <NextIntlClientProvider locale={locale} messages={messagesFor(locale)}>
        {node}
      </NextIntlClientProvider>,
    );
  });
  return host;
}

describe('ShowCancelledNotice', () => {
  it('draws nothing when the show goes ahead or the field is absent', async () => {
    expect((await mount(<ShowCancelledNotice cancellation={null} />)).textContent).toBe('');
    await act(async () => root?.unmount());
    expect((await mount(<ShowCancelledNotice cancellation={undefined} />)).textContent).toBe('');
  });

  it('says the show was cancelled, the ticket cannot be used, and the refund state apart', async () => {
    const el = await mount(
      <ShowCancelledNotice cancellation={{ scope: 'SHOW', refund: 'REQUESTED' }} />,
    );
    expect(el.textContent).toContain('Show cancelled');
    expect(el.textContent).toContain('This ticket cannot be used');
    expect(el.querySelector('[data-testid="show-cancelled-refund"]')?.textContent).toBe(
      'Refund: Requested, waiting for the organizer',
    );
  });

  it('a whole-event cancellation, refunded, in French', async () => {
    const el = await mount(
      <ShowCancelledNotice cancellation={{ scope: 'EVENT', refund: 'REFUNDED' }} />,
      'fr-CA',
    );
    expect(el.textContent).toContain('Événement annulé');
    expect(el.querySelector('[data-testid="show-cancelled-refund"]')?.textContent).toBe(
      'Remboursement: Remboursé',
    );
  });

  it('a ticket view, which carries no money, shows no refund line', async () => {
    const el = await mount(<ShowCancelledNotice cancellation={{ scope: 'SHOW' }} />);
    expect(el.querySelector('[data-testid="show-cancelled-refund"]')).toBeNull();
  });
});

describe('ShowCancelledPill', () => {
  it('names the scope', async () => {
    expect((await mount(<ShowCancelledPill scope="EVENT" />)).textContent).toBe('Event cancelled');
  });
});
