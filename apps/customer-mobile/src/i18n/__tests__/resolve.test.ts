import { resolveAppLocale } from '../resolve';

describe('which language the app opens in', () => {
  it('gives Quebec French for any French phone language', () => {
    expect(resolveAppLocale('auto', ['fr-FR'])).toBe('fr-CA');
    expect(resolveAppLocale('auto', ['fr-CA'])).toBe('fr-CA');
    expect(resolveAppLocale('auto', ['fr'])).toBe('fr-CA');
    expect(resolveAppLocale('auto', ['fr-BE', 'en-US'])).toBe('fr-CA');
  });

  it('gives English for everything else', () => {
    expect(resolveAppLocale('auto', ['en-US'])).toBe('en');
    expect(resolveAppLocale('auto', ['en-IN'])).toBe('en');
    expect(resolveAppLocale('auto', ['de-DE'])).toBe('en');
    expect(resolveAppLocale('auto', [])).toBe('en');
  });

  it("follows the phone's first choice, not a later one", () => {
    expect(resolveAppLocale('auto', ['en-US', 'fr-FR'])).toBe('en');
  });

  it('lets the override win over the phone', () => {
    expect(resolveAppLocale('en', ['fr-FR'])).toBe('en');
    expect(resolveAppLocale('fr-CA', ['en-US'])).toBe('fr-CA');
  });
});
