// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { messagesFor } from '@eticketsgo/i18n';
import { AvailabilityBadgePill, TicketAvailability } from './booking-brand';

/*
  The ticket row says "Only N left" or "Filling fast" only when the API sent a badge, and says
  nothing about how many are left otherwise. Sold out, closed and not-yet read as they always did.
*/

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function text(node: ReactElement, locale = 'en'): string {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <NextIntlClientProvider locale={locale} messages={messagesFor(locale as never)}>
        {node}
      </NextIntlClientProvider>,
    ),
  );
  return host.textContent ?? '';
}

describe('ticket availability badge', () => {
  it('says Only N left for a few-left badge', () => {
    expect(text(<TicketAvailability available={6} badge={{ kind: 'FEW_LEFT', count: 4 }} />)).toBe(
      'Only 4 left',
    );
  });

  it('says Filling fast, with no number', () => {
    expect(text(<TicketAvailability available={6} badge={{ kind: 'FILLING_FAST' }} />)).toBe(
      'Filling fast',
    );
  });

  it('without a badge, says the real number left ("20 left"), as it always did', () => {
    expect(text(<TicketAvailability available={20} badge={null} />)).toBe('20 left');
    expect(text(<TicketAvailability available={20} showCount />)).toBe('20 left');
  });

  it('says nothing about stock when the organizer hides the count', () => {
    expect(text(<TicketAvailability available={3} badge={null} showCount={false} />)).toBe('');
  });

  it('a badge wins over the plain count', () => {
    const badge = { kind: 'FEW_LEFT', count: 3 } as const;
    expect(text(<TicketAvailability available={3} badge={badge} />)).toBe('Only 3 left');
  });

  it('never shows a badge over sold out, closed or not-yet', () => {
    const badge = { kind: 'FEW_LEFT', count: 2 } as const;
    expect(text(<TicketAvailability available={0} badge={badge} />)).toMatch(/sold out/i);
    expect(text(<TicketAvailability available={2} badge={badge} saleState="CLOSED" />)).toBe(
      'Sales closed',
    );
    expect(text(<TicketAvailability available={2} badge={badge} saleState="NOT_YET" />)).toBe(
      'Sales have not opened yet',
    );
  });

  it('reads in French for Quebec', () => {
    expect(text(<AvailabilityBadgePill badge={{ kind: 'FEW_LEFT', count: 3 }} />, 'fr-CA')).toBe(
      'Il en reste 3',
    );
    expect(text(<AvailabilityBadgePill badge={{ kind: 'FILLING_FAST' }} />, 'fr-CA')).toBe(
      'Se remplit vite',
    );
  });
});
