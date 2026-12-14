// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { DEFAULT_LOCALE, messagesFor } from '@eticketsgo/i18n';
import { FromPrice } from './home/parts';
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

  it('a US card the API could not price all-in shows the face price + fees (fail closed)', () => {
    for (const fromPriceIncludesFees of [false, undefined]) {
      const el = render(
        <FromPrice
          event={{
            fromPriceMinor: 2_500,
            currency: 'USD',
            priceDisplayMode: 'all_in',
            fromPriceIncludesFees,
          }}
        />,
      );
      expect(el.textContent).toBe('From $25.00 + fees');
      expect(el.querySelector('[data-testid="price-plus-fees"]')).not.toBeNull();
      expect(el.querySelector('[data-testid="price-incl-fees"]')).toBeNull();
      act(() => root?.unmount());
    }
    const fr = render(
      <FromPrice
        event={{
          fromPriceMinor: 2_500,
          currency: 'USD',
          priceDisplayMode: 'all_in',
          fromPriceIncludesFees: false,
        }}
      />,
      'fr-CA',
    );
    expect(fr.textContent).toContain('+ frais');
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
