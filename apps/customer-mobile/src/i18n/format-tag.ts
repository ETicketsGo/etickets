import { type Locale } from '@eticketsgo/i18n';

/**
 * The Intl tag dates, times and numbers are formatted with.
 *
 * French is always 'fr-CA' (24-hour "21 h 00", "1 234,50 $"). English keeps the phone's own
 * tag, exactly as before this app had a second language, so an English ticket reads as it
 * always did.
 */
export function formatTagFor(locale: Locale, deviceTag: string): string {
  return locale === 'fr-CA' ? 'fr-CA' : deviceTag;
}
