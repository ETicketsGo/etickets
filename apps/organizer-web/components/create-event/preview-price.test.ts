import { describe, expect, it } from 'vitest';
import { ALL_IN_PREVIEW_TEXT, previewPriceText } from './preview-price';

const money = (minor: number, currency: string) =>
  `${currency === 'USD' ? '$' : 'Rs '}${(minor / 100).toFixed(2)}`;

describe('wizard buyer preview price (#785)', () => {
  it('a US event shows no face number, only what buyers see', () => {
    const p = previewPriceText({ fromMinor: 2_500, currency: 'USD', seated: false, money });
    expect(p).toEqual({ text: ALL_IN_PREVIEW_TEXT, showFrom: false });
    expect(p.text).not.toMatch(/\d/);
  });

  it('India is unchanged: the face price with "From"', () => {
    expect(previewPriceText({ fromMinor: 49_900, currency: 'INR', seated: false, money })).toEqual({
      text: 'Rs 499.00',
      showFrom: true,
    });
  });

  it('free and unpriced events read as before, in every market', () => {
    for (const currency of ['USD', 'INR']) {
      expect(previewPriceText({ fromMinor: 0, currency, seated: false, money }).text).toBe('Free');
      expect(previewPriceText({ fromMinor: null, currency, seated: true, money }).text).toBe(
        'Priced from the seat map',
      );
      expect(previewPriceText({ fromMinor: null, currency, seated: false, money }).text).toBe(
        'No price yet',
      );
    }
  });
});
