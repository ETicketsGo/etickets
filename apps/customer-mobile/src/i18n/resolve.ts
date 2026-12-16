import { DEFAULT_LOCALE, isLocale, resolveLocale, type Locale } from '@eticketsgo/i18n';

/** What the customer chose in Account: follow the phone, or pin a language. */
export type LanguagePreference = 'auto' | Locale;

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === 'auto' || isLocale(value);
}

/**
 * The app's language, from the customer's choice and the phone's language list.
 *
 * Same rule as the website (`resolveLocale` in the shared package): an explicit choice wins,
 * then the device language list matched loosely - fr, fr-FR, fr-BE and fr-CA all land on the
 * Quebec French catalogue - then English. Geography is never used.
 *
 * @param deviceTags BCP-47 tags, the phone's most preferred first ("fr-FR", "en-US").
 */
export function resolveAppLocale(
  preference: LanguagePreference,
  deviceTags: readonly string[],
): Locale {
  if (preference !== 'auto') return preference;
  return resolveLocale({ acceptLanguage: deviceTags.filter(Boolean).join(',') }) ?? DEFAULT_LOCALE;
}
