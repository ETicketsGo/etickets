import { resetLanguageStoreForTests, setLanguagePreference } from '../language-store';
import {
  formatDate,
  formatEventWhen,
  formatMoney,
  formatShortDate,
  formatShortTime,
} from '@/services/locale';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: { getItem: jest.fn(), setItem: jest.fn(() => Promise.resolve()) },
}));

// 2026-11-14 21:00 in Montreal (EST, UTC-5).
const SHOW = '2026-11-15T02:00:00Z';
const ZONE = 'America/Toronto';
const nbsp = (s: string) => s.replace(/[\u00a0\u202f]/g, ' ');

describe('money and dates in French (Canada)', () => {
  afterEach(() => resetLanguageStoreForTests());

  it('prints dollars the Canadian way', () => {
    setLanguagePreference('fr-CA');
    expect(nbsp(formatMoney(123450, 'CAD'))).toBe('1 234,50 $');
    // A bare "$" means Canadian dollars in Quebec: a US price must say "$ US".
    expect(nbsp(formatMoney(3500, 'USD'))).toBe('35,00 $ US');
  });

  it('prints rupees with the rupee sign, as the website does, never the bare code', () => {
    setLanguagePreference('fr-CA');
    const text = nbsp(formatMoney(149900, 'INR'));
    expect(text).not.toContain('INR');
    expect(text).toContain('₹');
    expect(text).toMatch(/^1 499(,00)? ₹$/);
  });

  it('keeps English money unchanged', () => {
    expect(formatMoney(3500, 'USD')).toBe('$35.00');
  });

  it('prints the date and 24-hour time in French, at the venue', () => {
    setLanguagePreference('fr-CA');
    expect(nbsp(formatShortDate(SHOW, ZONE))).toBe('sam. 14 nov.');
    expect(nbsp(formatShortTime(SHOW, ZONE))).toBe('21 h 00');
    expect(nbsp(formatEventWhen(SHOW, ZONE))).toBe('sam. 14 nov., 21 h 00');
    expect(nbsp(formatDate(SHOW, ZONE))).toMatch(/14 nov\. 2026/);
  });

  it('keeps the English storefront date unchanged', () => {
    expect(formatShortDate(SHOW, ZONE)).toBe('Sat 14 Nov');
    expect(formatShortTime(SHOW, ZONE)).toBe('9:00 pm');
  });
});
