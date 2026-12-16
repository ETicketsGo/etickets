import { t, tk } from '@/i18n';

/** The countries we name, by the key of their name in each language. */
const COUNTRY_KEYS: Record<string, string> = {
  IN: tk('mobileAccount.country.IN'),
  US: tk('mobileAccount.country.US'),
  CA: tk('mobileAccount.country.CA'),
  GB: tk('mobileAccount.country.GB'),
  AE: tk('mobileAccount.country.AE'),
  SG: tk('mobileAccount.country.SG'),
  AU: tk('mobileAccount.country.AU'),
  NZ: tk('mobileAccount.country.NZ'),
  DE: tk('mobileAccount.country.DE'),
  FR: tk('mobileAccount.country.FR'),
  IE: tk('mobileAccount.country.IE'),
  MY: tk('mobileAccount.country.MY'),
  SA: tk('mobileAccount.country.SA'),
  QA: tk('mobileAccount.country.QA'),
};

/** A country's name in the language in use; `fallback` (the English name) for any code not listed. */
export function countryName(code: string, fallback: string): string {
  const key = COUNTRY_KEYS[code.toUpperCase()];
  return key ? t(key) : fallback;
}
