import { formatMoney } from '@/services/locale';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: { getItem: jest.fn(), setItem: jest.fn(() => Promise.resolve()) },
}));

/**
 * A price is printed in the currency the API sent for it, or not at all. Screens fell back to
 * 'INR' when a session had no ticket types yet, so a United States event could read "Rs 25".
 */
describe('formatMoney without a currency', () => {
  it('prints a dash, never an assumed rupee price', () => {
    expect(formatMoney(2500, null)).toBe('—');
    expect(formatMoney(2500, undefined)).toBe('—');
    expect(formatMoney(2500, '')).toBe('—');
  });

  it('prints the currency it is given', () => {
    expect(formatMoney(2500, 'USD')).toBe('$25.00');
    expect(formatMoney(149900, 'INR')).not.toMatch(/\$/);
  });
});
