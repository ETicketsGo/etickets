import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Localization from 'expo-localization';
import {
  LANGUAGE_STORAGE_KEY,
  activeLocale,
  loadLanguagePreference,
  resetLanguageStoreForTests,
  setLanguagePreference,
  useLanguageStore,
} from '../language-store';
import { t } from '..';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: { getItem: jest.fn(), setItem: jest.fn(() => Promise.resolve()) },
}));
jest.mock('expo-localization', () => ({ getLocales: jest.fn() }));

const getLocales = Localization.getLocales as jest.Mock;
const getItem = AsyncStorage.getItem as jest.Mock;
const setItem = AsyncStorage.setItem as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  getLocales.mockReturnValue([{ languageTag: 'en-US' }]);
  resetLanguageStoreForTests();
});

describe('the language setting', () => {
  it('follows a French phone by default', () => {
    getLocales.mockReturnValue([{ languageTag: 'fr-FR' }]);
    resetLanguageStoreForTests();
    expect(activeLocale()).toBe('fr-CA');
  });

  it('changes at once and is saved', () => {
    expect(t('common.action.back')).toBe('Back');
    setLanguagePreference('fr-CA');
    expect(useLanguageStore.getState().locale).toBe('fr-CA');
    expect(t('common.action.back')).toBe('Retour');
    expect(setItem).toHaveBeenCalledWith(LANGUAGE_STORAGE_KEY, 'fr-CA');
  });

  it('goes back to the phone language on Automatic', () => {
    setLanguagePreference('fr-CA');
    setLanguagePreference('auto');
    expect(activeLocale()).toBe('en');
  });

  it('restores a saved choice at launch', async () => {
    getItem.mockResolvedValue('fr-CA');
    loadLanguagePreference();
    await new Promise((r) => setTimeout(r, 0));
    expect(activeLocale()).toBe('fr-CA');
    expect(useLanguageStore.getState().preference).toBe('fr-CA');
  });

  it('ignores a saved value it does not know', async () => {
    getItem.mockResolvedValue('de');
    loadLanguagePreference();
    await new Promise((r) => setTimeout(r, 0));
    expect(activeLocale()).toBe('en');
  });
});
