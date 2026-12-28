import { useCallback } from 'react';
import { format, lookup, LOCALE_LABEL, LOCALES, type Locale } from '@eticketsgo/i18n';
import { activeLocale, useLanguageStore } from './language-store';

export {
  activeLocale,
  loadLanguagePreference,
  setLanguagePreference,
  useLanguageStore,
} from './language-store';
export { isLanguagePreference, resolveAppLocale, type LanguagePreference } from './resolve';
export { formatTagFor } from './format-tag';
export { LOCALE_LABEL, LOCALES, type Locale };

export type TValues = Record<string, string | number | null | undefined>;
export type TFunction = (key: string, values?: TValues) => string;

/** Look a message up in one locale, filling `{placeholders}`. A missing key names itself. */
export function translate(locale: Locale, key: string, values?: TValues): string {
  const template = lookup(locale, key);
  return template === undefined ? key : format(template, values, locale);
}

/**
 * For code that is not a component (services, schemas, alert helpers): the language in use at
 * the moment of the call. A component must use `useT()` instead, so it re-renders on a change.
 */
export function t(key: string, values?: TValues): string {
  return translate(activeLocale(), key, values);
}

/** The translate function for the current language; re-renders the component when it changes. */
export function useT(): TFunction {
  const locale = useLanguageStore((s) => s.locale);
  return useCallback((key, values) => translate(locale, key, values), [locale]);
}

/** The language in use, re-rendering on change. */
export function useLocale(): Locale {
  return useLanguageStore((s) => s.locale);
}

/**
 * Marks a message key held in data (a table, a config object) so the key-coverage test finds it
 * and the text is looked up later with `t(...)`: `{ label: tk('namespace.group.key') }`.
 */
export function tk(key: string): string {
  return key;
}
