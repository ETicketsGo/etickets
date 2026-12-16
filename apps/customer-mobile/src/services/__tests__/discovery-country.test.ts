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

  it('never decides from the language alone', () => {
    expect(discoveryCountry('UTC', 'IN')).toBeNull();
    expect(discoveryCountry(undefined, 'CA')).toBeNull();
    expect(discoveryCountry('Europe/London', 'US')).toBeNull();
  });

  it('a traveller is where the clock says, whatever the language', () => {
    // An Indian phone (English India) carried to Toronto, a US phone carried to Hyderabad.
    expect(discoveryCountry('America/Toronto', 'IN')).toBe('CA');
    expect(discoveryCountry('Asia/Kolkata', 'US')).toBe('IN');
    expect(discoveryCountry('America/Vancouver', 'IN')).toBe('CA');
    expect(discoveryCountry('America/Los_Angeles', 'CA')).toBe('US');
  });

  it('says nothing rather than inventing the US', () => {
    expect(discoveryCountry('Europe/London', 'GB')).toBeNull();
    expect(discoveryCountry('Asia/Dubai', 'AE')).toBeNull();
    expect(discoveryCountry(null, null)).toBeNull();
  });
});
