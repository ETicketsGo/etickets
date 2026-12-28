import { categoryPriceLabel } from '../seat-legend';

jest.mock('@/theme', () => ({ useTheme: () => ({}) }));
jest.mock('@/ui', () => ({ Text: () => null }));

const usLayout = { priceDisplayMode: 'all_in', allInPriceMinorByPrice: { '2000': 2350 } };

describe('categoryPriceLabel', () => {
  it('shows the all-in price with incl. fees for an all-in market', () => {
    expect(categoryPriceLabel(2000, 'USD', usLayout)).toBe('$23.50 incl. fees');
  });
  it('shows no number when the all-in price is withheld', () => {
    expect(categoryPriceLabel(2500, 'USD', usLayout)).toBe('Price shown at checkout');
  });
  it('keeps itemised (India) exactly as before', () => {
    const label = categoryPriceLabel(30000, 'INR', { priceDisplayMode: 'itemised' });
    expect(label).not.toContain('incl. fees');
    expect(categoryPriceLabel(30000, 'INR', null)).toBe(label);
  });
  it('treats a missing layout (old API) as itemised', () => {
    expect(categoryPriceLabel(2000, 'USD', undefined)).not.toContain('incl. fees');
  });
});
