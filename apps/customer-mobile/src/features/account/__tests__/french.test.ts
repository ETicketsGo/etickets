import { AxiosError } from 'axios';
import { setLanguagePreference } from '@/i18n';
import { resetLanguageStoreForTests } from '@/i18n/language-store';
import { loginErrorMessage, messageForError, paymentErrorTitle } from '@/services/errors';
import { legalLinks } from '@/services/legal';
import { followLabel, followedSince } from '@/features/following/following';
import { noLongerOnSaleNote } from '@/features/saved/saved-events';
import { countryName } from '@/features/account/country-name';
import { isDeletionConfirmed } from '@/features/account/delete-account';
import { liveEventsText } from '@/features/organizers/schema';

function status(code: number): AxiosError {
  const err = new AxiosError('failed');
  err.response = { status: code, data: {}, statusText: '', headers: {}, config: {} as never };
  return err;
}

describe('the account, auth, following and discovery wording in French (Quebec)', () => {
  beforeEach(async () => {
    resetLanguageStoreForTests();
    await setLanguagePreference('fr-CA');
  });
  afterAll(() => resetLanguageStoreForTests());

  it('says errors in French', () => {
    expect(messageForError(status(401))).toBe('Veuillez vous reconnecter.');
    expect(messageForError(status(500))).toMatch(/de notre côté/);
    expect(paymentErrorTitle(new Error('x'))).toBe("Une erreur s'est produite");
    expect(loginErrorMessage(new Error('x'))).toBe('x');
  });

  it('labels the legal links in French', () => {
    expect(legalLinks().map((l) => l.label)).toContain('Politique de confidentialité');
  });

  it('words follow, saved and organizer lines in French, with plurals', () => {
    expect(followLabel(false)).toBe('Suivre');
    expect(followedSince('2026-01-03T00:00:00Z', 2)).toMatch(
      /^Depuis le .* - 2 événements en vente$/,
    );
    expect(noLongerOnSaleNote(5, 4)).toBe(
      "1 événement enregistré n'est plus en vente et n'est pas affiché.",
    );
    expect(liveEventsText(1)).toBe('1 événement en vente');
  });

  it('names countries in French and accepts the French delete word', () => {
    expect(countryName('US', 'United States')).toBe('États-Unis');
    expect(countryName('ZZ', 'Zedland')).toBe('Zedland');
    expect(isDeletionConfirmed(' supprimer ')).toBe(true);
    expect(isDeletionConfirmed('DELETE')).toBe(true);
  });
});
