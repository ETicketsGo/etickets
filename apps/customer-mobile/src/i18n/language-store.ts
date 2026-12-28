import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Localization from 'expo-localization';
import { create } from 'zustand';
import { type Locale } from '@eticketsgo/i18n';
import { isLanguagePreference, resolveAppLocale, type LanguagePreference } from './resolve';

/** A device setting in AsyncStorage, like the city choice: sign-out does not clear it. */
export const LANGUAGE_STORAGE_KEY = 'etg.language';

function deviceTags(): string[] {
  try {
    return Localization.getLocales().map((l) => l.languageTag);
  } catch {
    return [];
  }
}

interface LanguageState {
  preference: LanguagePreference;
  /** The language actually in use: the preference resolved against the phone. */
  locale: Locale;
  ready: boolean;
  loading: boolean;
}

const initial = (): LanguageState => ({
  preference: 'auto',
  locale: resolveAppLocale('auto', deviceTags()),
  ready: false,
  loading: false,
});

export const useLanguageStore = create<LanguageState>(() => initial());

/** Tests start each case from a fresh launch. */
export function resetLanguageStoreForTests(): void {
  useLanguageStore.setState(initial());
}

/** The language in use right now, for code that is not a component. */
export function activeLocale(): Locale {
  return useLanguageStore.getState().locale;
}

/** Apply a choice at once: no restart, every mounted screen re-renders from the store. */
export function setLanguagePreference(preference: LanguagePreference): void {
  useLanguageStore.setState({
    preference,
    locale: resolveAppLocale(preference, deviceTags()),
    ready: true,
  });
  void AsyncStorage.setItem(LANGUAGE_STORAGE_KEY, preference).catch(() => {
    /* honoured for this session even if it cannot be saved */
  });
}

/** Read the saved choice once at launch. A choice made while it loads is newer and wins. */
export function loadLanguagePreference(): void {
  const state = useLanguageStore.getState();
  if (state.ready || state.loading) return;
  useLanguageStore.setState({ loading: true });
  AsyncStorage.getItem(LANGUAGE_STORAGE_KEY)
    .then((stored) => {
      if (isLanguagePreference(stored) && !useLanguageStore.getState().ready) {
        useLanguageStore.setState({
          preference: stored,
          locale: resolveAppLocale(stored, deviceTags()),
        });
      }
    })
    .catch(() => {
      /* an unreadable preference falls back to the phone's language */
    })
    .finally(() => useLanguageStore.setState({ ready: true, loading: false }));
}
