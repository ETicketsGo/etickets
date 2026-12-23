import { resetLanguageStoreForTests } from '@/i18n/language-store';
import { setLanguagePreference } from '@/i18n';
import { ticketTypeSchema } from '../schema';
import { availabilityBadgeText } from '../availability-badge';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: { getItem: jest.fn(), setItem: jest.fn(() => Promise.resolve()) },
}));

const ticket = {
  id: 't1',
  name: 'General',
  priceMinor: 1000,
  currency: 'USD',
  maxPerOrder: 6,
  available: 6,
};

describe('availability badge', () => {
  beforeEach(() => resetLanguageStoreForTests());
  afterAll(() => resetLanguageStoreForTests());

  it('says Only N left or Filling fast, and nothing without a badge', () => {
    expect(availabilityBadgeText({ kind: 'FEW_LEFT', count: 4 })).toBe('Only 4 left');
    expect(availabilityBadgeText({ kind: 'FILLING_FAST' })).toBe('Filling fast');
    expect(availabilityBadgeText(null)).toBeNull();
    expect(availabilityBadgeText(undefined)).toBeNull();
  });

  it('is plain ASCII in English', () => {
    expect(availabilityBadgeText({ kind: 'FEW_LEFT', count: 4 })).toMatch(/^[\x20-\x7e]+$/);
    expect(availabilityBadgeText({ kind: 'FILLING_FAST' })).toMatch(/^[\x20-\x7e]+$/);
  });

  it('reads in French for Quebec', async () => {
    await setLanguagePreference('fr-CA');
    expect(availabilityBadgeText({ kind: 'FEW_LEFT', count: 3 })).toBe('Il en reste 3');
    expect(availabilityBadgeText({ kind: 'FILLING_FAST' })).toBe('Se remplit vite');
  });

  it('is optional in the API contract, so an older API still parses', () => {
    expect(ticketTypeSchema.parse(ticket).availabilityBadge).toBeUndefined();
    expect(
      ticketTypeSchema.parse({ ...ticket, availabilityBadge: { kind: 'FILLING_FAST' } })
        .availabilityBadge,
    ).toEqual({ kind: 'FILLING_FAST' });
    expect(
      ticketTypeSchema.parse({ ...ticket, availabilityBadge: null }).availabilityBadge,
    ).toBeNull();
  });
});
