// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { DEFAULT_LOCALE, messagesFor } from '@eticketsgo/i18n';
import { RefundTerms } from './refund-terms';

/*
  An event that keeps selling while it runs sells after the start, and refunds close at the
  start whatever the cut-off, so the buyer is told before paying.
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

function render(props: Parameters<typeof RefundTerms>[0]) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <NextIntlClientProvider locale={DEFAULT_LOCALE} messages={messagesFor(DEFAULT_LOCALE)}>
        <RefundTerms {...props} />
      </NextIntlClientProvider>,
    ),
  );
  return host.textContent ?? '';
}

const NOW = Date.parse('2026-12-20T19:00:00Z');

describe('RefundTerms for a show that has started', () => {
  it('says a ticket bought now cannot be cancelled for a refund', () => {
    const text = render({
      refundsEnabled: true,
      refundCutoffHours: 0,
      startsAt: '2026-12-20T18:00:00Z',
      now: NOW,
    });
    expect(text).toContain(
      'This event has already started. Tickets bought now cannot be cancelled for a refund.',
    );
    expect(text).not.toContain('Refunds are open until the show starts.');
  });

  it('keeps the organizer rule for a show still to come', () => {
    const text = render({
      refundsEnabled: true,
      refundCutoffHours: 0,
      startsAt: '2026-12-20T20:00:00Z',
      now: NOW,
    });
    expect(text).toContain('Refunds are open until the show starts.');
    expect(text).not.toContain('already started');
  });
});

describe('RefundTerms says what comes back by who cancels (owner policy 2026-12-12)', () => {
  it('tells the buyer both cases, and why, when they can cancel', () => {
    const text = render({
      refundsEnabled: true,
      refundCutoffHours: 0,
      startsAt: '2026-12-21T18:00:00Z',
      now: NOW,
    });
    expect(text).toContain('If you cancel: you get the ticket price and its tax back.');
    expect(text).toContain(
      'If the event is cancelled, by the organizer or by ETicketsGo: you get everything back, fees included',
    );
    // Who bears the provider's fee depends on why it was cancelled (owner rules 2026-12-13); the
    // buyer is told only that it is not theirs.
    expect(text).toContain('the payment processing cost is not yours to pay');
    expect(text).not.toContain('The organizer pays the payment processing cost');
  });

  it('leaves out "if you cancel" where the buyer cannot cancel, keeps the organizer case', () => {
    const text = render({ refundsEnabled: false, now: NOW });
    expect(text).not.toContain('If you cancel:');
    expect(text).toContain('If the event is cancelled, by the organizer or by ETicketsGo');
  });

  it('when the organizer pays the fees, never says the buyer loses fees', () => {
    const text = render({
      refundsEnabled: true,
      refundCutoffHours: 0,
      startsAt: '2026-12-21T18:00:00Z',
      buyerPaysFees: false,
      now: NOW,
    });
    expect(text).not.toContain('fees are kept');
    expect(text).toContain('You were not charged any fees on this booking.');
    expect(text).toContain(
      'If the event is cancelled, by the organizer or by ETicketsGo: you get everything you paid back',
    );
  });
});
