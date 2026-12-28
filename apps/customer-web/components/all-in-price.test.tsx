// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { DEFAULT_LOCALE, messagesFor } from '@eticketsgo/i18n';
import { FromPrice } from './home/parts';
import { ShowtimePill } from './showtimes/showtime-pill';
import { PriceBreakdown, type QuotedFees } from './price-breakdown';

/*
  US all-in pricing (issue #785, FTC 16 CFR Part 464): a US card says its price includes every
  fee, and the checkout's total is the most prominent figure. An Indian card is byte-identical
  to the card every event rendered before the change (no display mode at all).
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

function render(node: ReactElement, locale: string = DEFAULT_LOCALE): HTMLElement {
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
  return host;
}

function html(node: ReactElement): string {
  const out = render(node).innerHTML;
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  return out;
}

describe('listing card price', () => {
  it('a US card leads with the all-in price and says it includes fees', () => {
    const el = render(
      <FromPrice
        event={{
          fromPriceMinor: 2_703,
          currency: 'USD',
          priceDisplayMode: 'all_in',
          fromPriceIncludesFees: true,
        }}
      />,
    );
    expect(el.textContent).toBe('From $27.03 incl. fees');
    expect(el.querySelector('[data-testid="price-incl-fees"]')).not.toBeNull();
  });

  it('an Indian card is exactly the card rendered before #785', () => {
    const before = html(<FromPrice event={{ fromPriceMinor: 49_900, currency: 'INR' }} />);
    const after = html(
      <FromPrice
        event={{ fromPriceMinor: 49_900, currency: 'INR', priceDisplayMode: 'itemised' }}
      />,
    );
    expect(after).toBe(before);
    expect(after).toMatchInlineSnapshot(
      `"<span class="text-brand-meta text-brand-ink-3">From <span class="whitespace-nowrap tabular-nums text-brand-ui font-semibold text-brand-ink">₹499</span></span>"`,
    );
  });

  it('a US card with no honest all-in figure shows NO number, just "See prices" (#785 phase 2)', () => {
    const cards = [
      // The API withheld it: no number at all.
      { fromPriceMinor: null, fromPriceIncludesFees: false, fromPriceWithheld: true },
      // A number the API does not vouch for as all-in (a card saved before): still no number.
      { fromPriceMinor: 2_500, fromPriceIncludesFees: false },
      { fromPriceMinor: 2_500 },
    ];
    for (const card of cards) {
      const el = render(
        <FromPrice event={{ currency: 'USD', priceDisplayMode: 'all_in', ...card }} />,
      );
      expect(el.textContent).toBe('See prices');
      expect(el.textContent).not.toMatch(/\d/);
      expect(el.textContent).not.toContain('+ fees');
      expect(el.querySelector('[data-testid="price-withheld"]')).not.toBeNull();
      act(() => root?.unmount());
    }
    const fr = render(
      <FromPrice
        event={{
          fromPriceMinor: null,
          currency: 'USD',
          priceDisplayMode: 'all_in',
          fromPriceWithheld: true,
        }}
      />,
      'fr-CA',
    );
    expect(fr.textContent).toBe('Voir les prix');
  });

  it('an Indian card is never withheld, whatever the flags say', () => {
    const el = render(
      <FromPrice
        event={{
          fromPriceMinor: 49_900,
          currency: 'INR',
          priceDisplayMode: 'itemised',
          fromPriceIncludesFees: false,
          fromPriceWithheld: false,
        }}
      />,
    );
    expect(el.textContent).toBe('From ₹499');
  });

  it('a US event with no ticket at all shows nothing, as before', () => {
    const el = render(
      <FromPrice event={{ fromPriceMinor: null, currency: 'USD', priceDisplayMode: 'all_in' }} />,
    );
    expect(el.textContent).toBe('');
  });

  it('a free US event still just says Free', () => {
    const el = render(
      <FromPrice event={{ fromPriceMinor: 0, currency: 'USD', priceDisplayMode: 'all_in' }} />,
    );
    expect(el.textContent).toBe('Free');
  });

  it('French (Quebec) says the fees are included too', () => {
    const el = render(
      <FromPrice
        event={{
          fromPriceMinor: 2_703,
          currency: 'USD',
          priceDisplayMode: 'all_in',
          fromPriceIncludesFees: true,
        }}
      />,
      'fr-CA',
    );
    expect(el.textContent).toContain('frais inclus');
  });
});

describe('US checkout', () => {
  // The quote for one $25.00 ticket: $1.50 booking fee, 2% processing ($0.53).
  const US_QUOTE: QuotedFees = {
    currency: 'USD',
    subtotalMinor: 2_500,
    discountMinor: 0,
    bookingFeeMinor: 150,
    paymentFeeMinor: 53,
    customerFeeMinor: 203,
    totalMinor: 2_703,
  };

  it('the total is the checkout total and the most prominent figure', () => {
    const el = render(<PriceBreakdown quote={US_QUOTE} />);
    const total = el.querySelector('[data-testid="price-total"]')!;
    expect(total.textContent).toBe('$27.03');
    // The total is drawn at figure size; no other amount in the breakdown is.
    expect(total.className).toContain('text-brand-figure');
    const figures = el.querySelectorAll('[class*="text-brand-figure"]');
    expect(figures).toHaveLength(1);
    // And the breakdown is still there, as secondary detail.
    expect(el.textContent).toContain('$25.00');
  });
});

describe('total before the quote arrives (#785 review)', () => {
  it('shows no figure when there is no honest all-in total yet', () => {
    const el = render(
      <PriceBreakdown quote={null} fallbackTotalMinor={null} fallbackCurrency="USD" />,
    );
    expect(el.querySelector('[data-testid="price-total"]')!.textContent).toBe('-');
  });

  it('shows the all-in fallback it is given, and India keeps its face subtotal', () => {
    const us = render(
      <PriceBreakdown quote={null} fallbackTotalMinor={5_404} fallbackCurrency="USD" />,
    );
    expect(us.querySelector('[data-testid="price-total"]')!.textContent).toBe('$54.04');
    act(() => root?.unmount());
    const india = render(
      <PriceBreakdown quote={null} fallbackTotalMinor={79_900} fallbackCurrency="INR" />,
    );
    expect(india.querySelector('[data-testid="price-total"]')!.textContent).toBe('₹799');
  });
});

describe('showtime pill price (#785 phase 2)', () => {
  const show = (patch: Record<string, unknown>) =>
    ({
      sessionId: 's1',
      startsAt: '2027-01-10T03:00:00Z',
      availability: 'AVAILABLE',
      format: null,
      screen: null,
      cinema: { id: 'c1', name: 'Hall', brand: null, timezone: 'America/New_York' },
      currency: 'USD',
      ...patch,
    }) as never;

  it('a US show with no honest all-in figure says "see prices", with no number', () => {
    const el = render(
      <ShowtimePill
        show={show({
          fromPriceMinor: null,
          priceDisplayMode: 'all_in',
          fromPriceIncludesFees: false,
          fromPriceWithheld: true,
        })}
      />,
    );
    const link = el.querySelector('[data-testid="showtime"]')!;
    expect(link.textContent).toContain('see prices');
    expect(link.getAttribute('aria-label')).toContain('see prices');
    expect(link.textContent).not.toContain('$');
    expect(link.textContent).not.toContain('+ fees');
  });

  it('a US show with an all-in figure says it includes fees', () => {
    const el = render(
      <ShowtimePill
        show={show({
          fromPriceMinor: 1_836,
          priceDisplayMode: 'all_in',
          fromPriceIncludesFees: true,
        })}
      />,
    );
    expect(el.textContent).toContain('$18.36 incl. fees');
  });

  it('an Indian show is unchanged: the face price, no label', () => {
    const el = render(
      <ShowtimePill
        show={show({ fromPriceMinor: 25_000, currency: 'INR', priceDisplayMode: 'itemised' })}
      />,
    );
    expect(el.textContent).toContain('\u20b9250');
    expect(el.textContent).not.toContain('fees');
  });
});
