import { discoveryCountry } from '../locale';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ regionCode: 'GB', languageTag: 'en-GB' }],
  getCalendars: () => [{ timeZone: 'America/Denver' }],
}));

/*
  Where discovery thinks the phone is. The PROD defect (2026-12-15): an English (UK) or
  English (US) phone in India was scoped to the US, because the language region decided and
  anything unknown became US. The clock decides now.
*/
describe('discoveryCountry', () => {
  it('a phone in India is India whatever its language', () => {
    expect(discoveryCountry('Asia/Kolkata', 'US')).toBe('IN');
    expect(discoveryCountry('Asia/Kolkata', 'GB')).toBe('IN');
    expect(discoveryCountry('Asia/Calcutta', undefined)).toBe('IN');
  });

  it('reads US and Canadian clocks', () => {
    expect(discoveryCountry('America/Denver', 'GB')).toBe('US');
    expect(discoveryCountry('America/Indiana/Indianapolis', 'IN')).toBe('US');
    expect(discoveryCountry('America/Toronto', 'US')).toBe('CA');
  });

  it('falls back to the language region only for a market we know', () => {
    expect(discoveryCountry('UTC', 'IN')).toBe('IN');
    expect(discoveryCountry(undefined, 'ca')).toBe('CA');
  });

  it('says nothing rather than inventing the US', () => {
    expect(discoveryCountry('Europe/London', 'GB')).toBeNull();
    expect(discoveryCountry('Asia/Dubai', 'AE')).toBeNull();
    expect(discoveryCountry(null, null)).toBeNull();
  });
});
