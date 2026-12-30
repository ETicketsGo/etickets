import * as Localization from 'expo-localization';
import { money, dateOnly, dateTime } from '@eticketsgo/shared-types';
import { activeLocale } from '@/i18n/language-store';
import { formatTagFor } from '@/i18n/format-tag';

/**
 * Device locale, region and the formatters bound to them.
 *
 * WHAT THIS DOES NOT DO: choose a currency to charge in. An event's currency comes from
 * the API and belongs to the event, not the viewer — a Canadian buying an Indian event's
 * ticket pays INR, and showing that price as "CA$1,299" because the phone is set to
 * Canada would be a lie about what the card will be debited. The region here only picks
 * the *default* discovery market and the digit/date conventions used to render whatever
 * currency the backend sends.
 */

/** Markets the product ships in. Anything else falls back to US conventions. */
export const SUPPORTED_REGIONS = ['IN', 'US', 'CA'] as const;
export type Region = (typeof SUPPORTED_REGIONS)[number];

function detectRegion(): Region {
  const code = Localization.getLocales()[0]?.regionCode?.toUpperCase();
  return (SUPPORTED_REGIONS as readonly string[]).includes(code ?? '') ? (code as Region) : 'US';
}

/*
  WHERE THE PHONE IS, FOR DISCOVERY: THE TIME ZONE FIRST, NOT THE LANGUAGE.

  `detectRegion` reads the language's region, and turns anything outside IN/US/CA into US.
  That was fed to discovery as "where this person is", so a phone in Hyderabad set to
  English (United States) or English (United Kingdom) - common on Indian phones - was
  scoped to the US and "All cities" came back empty. The clock is set by the network and
  says where the phone actually is, and is only a fallback for a choice the customer has not
  made yet. Without a known zone the answer is "no idea", never a guess from the language.
*/
const INDIA_ZONES = new Set(['Asia/Kolkata', 'Asia/Calcutta']);
const CANADA_ZONES = new Set([
  'America/Toronto',
  'America/Montreal',
  'America/Vancouver',
  'America/Edmonton',
  'America/Winnipeg',
  'America/Regina',
  'America/Halifax',
  'America/St_Johns',
  'America/Moncton',
  'America/Whitehorse',
  'America/Yellowknife',
  'America/Iqaluit',
  'America/Glace_Bay',
  'America/Goose_Bay',
  'America/Swift_Current',
  'America/Dawson_Creek',
]);
const US_ZONES = new Set([
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Phoenix',
  'America/Anchorage',
  'America/Boise',
  'America/Detroit',
  'America/Juneau',
  'America/Adak',
  'America/Menominee',
  'Pacific/Honolulu',
]);

/**
 * The country to scope discovery to, or null when the clock does not say. The language
 * region is NOT used: a language is not a location (owner rule, 2026-12-16), and English
 * (US) is a common setting on phones in India. The second argument is kept so callers and
 * tests read the same; it is deliberately ignored.
 */
export function discoveryCountry(
  timeZone: string | null | undefined,
  _languageRegion?: string | null,
): Region | null {
  const zone = timeZone ?? '';
  if (INDIA_ZONES.has(zone)) return 'IN';
  if (CANADA_ZONES.has(zone)) return 'CA';
  if (US_ZONES.has(zone) || /^America\/(Indiana|Kentucky|North_Dakota)\//.test(zone)) return 'US';
  return null;
}

function detectLocale(): string {
  // languageTag is a full BCP-47 tag ("en-IN"), which is what Intl wants.
  return Localization.getLocales()[0]?.languageTag ?? 'en-US';
}

function detectTimeZone(): string {
  return Localization.getCalendars()[0]?.timeZone ?? 'UTC';
}

/**
 * Resolved once at module load (re-reading it on every render would put a native bridge call
 * in the render path of every price on screen). The APP's language, which the customer can
 * change at once, is separate: see `@/i18n`.
 */
export const deviceLocale = {
  region: detectRegion(),
  tag: detectLocale(),
  timeZone: detectTimeZone(),
  /** Where the phone is, for discovery only. See `discoveryCountry`. */
  country: discoveryCountry(detectTimeZone(), Localization.getLocales()[0]?.regionCode),
};

/** The market's default currency — used only where nothing else specifies one. */
export const REGION_CURRENCY: Record<Region, string> = { IN: 'INR', US: 'USD', CA: 'CAD' };

/**
 * Format an integer minor-unit amount in the currency the API supplied.
 *
 * No currency, no price: a dash, never a guess. Screens used to fall back to 'INR' when the
 * currency was missing, which printed a United States event's price in rupees.
 */
export function formatMoney(
  minor: number | null | undefined,
  currency: string | null | undefined,
): string {
  if (!currency) return '—';
  // French prints the Canadian way ("1 234,50 $", "35,00 $ US", "1 499 ₹"), as the website
  // does; English is unchanged below.
  if (activeLocale() === 'fr-CA') {
    const text = money(minor, currency, 'fr-CA');
    const symbol = minor == null ? null : frenchSymbolFix(currency);
    // Digits and separators never contain letters, so the code can only be the symbol.
    return symbol ? text.replace(currency, symbol) : text;
  }
  // The CURRENCY picks the conventions, exactly as on the website (shared-types `money`):
  // a rupee price prints "Rs 1,499" with Indian grouping and no ".00" on whole rupees, a
  // dollar price "$35.00", whoever is looking. Passing the phone's locale here printed
  // "US$35.00" on an English (UK) phone, and an Indian price differently from the site.
  return money(minor, currency);
}

/**
 * Format an event time. `timeZone` should be the VENUE's zone when the API provides one:
 * a 7pm show in Mumbai is 7pm for everyone holding a ticket to it, and rendering it in
 * the phone's zone would tell a traveller the wrong start time.
 */
export function formatDateTime(value: string | Date | null | undefined, timeZone?: string): string {
  return dateTime(value, formatTag(), timeZone);
}

export function formatDate(value: string | Date | null | undefined, timeZone?: string): string {
  return dateOnly(value, formatTag(), timeZone);
}

/** The Intl tag for what is on screen: fr-CA in French, the phone's own tag in English. */
export function formatTag(): string {
  return formatTagFor(activeLocale(), deviceLocale.tag);
}

function parts(
  value: string | Date,
  options: Intl.DateTimeFormatOptions,
  timeZone?: string,
): string {
  const date = typeof value === 'string' ? new Date(value) : value;
  try {
    return date.toLocaleString(formatTag(), { ...options, timeZone });
  } catch {
    // An unknown zone name throws a RangeError; the device's zone beats nothing.
    return date.toLocaleString(formatTag(), options);
  }
}

/**
 * A date's parts, each formatted on its own: "Sat", "14", "Nov". Built from parts rather
 * than by splitting a formatted string, because the ORDER depends on the phone's language:
 * en-US prints "Fri, Oct 30" and en-GB "Fri 30 Oct", and splitting by position put the
 * month where the day goes on a US phone.
 */
export function dateParts(
  value: string | Date,
  timeZone?: string,
): { weekday: string; day: string; month: string } {
  return {
    weekday: parts(value, { weekday: 'short' }, timeZone),
    day: parts(value, { day: 'numeric' }, timeZone),
    month: parts(value, { month: 'short' }, timeZone),
  };
}

/**
 * The storefront's short date, "Sat 14 Nov", in that order whatever the phone's language,
 * so a ticket reads the same in the app and on the website. In the VENUE's zone.
 */
export function formatShortDate(value: string | Date, timeZone?: string): string {
  // French orders and spells its own way ("sam. 14 nov."), so Intl does the whole line.
  if (activeLocale() === 'fr-CA') {
    return parts(value, { weekday: 'short', day: 'numeric', month: 'short' }, timeZone);
  }
  const p = dateParts(value, timeZone);
  return `${p.weekday} ${p.day} ${p.month}`;
}

/**
 * The storefront's time: "9:00 pm". Twelve-hour with a lower-case suffix, as the website
 * prints it, whatever the phone's own clock setting, so a ticket reads the same on both.
 */
export function formatShortTime(value: string | Date, timeZone?: string): string {
  // French clocks are 24-hour ("21 h 00"): no am/pm suffix to fix up.
  if (activeLocale() === 'fr-CA') {
    return parts(value, { hour: 'numeric', minute: '2-digit', hour12: false }, timeZone);
  }
  return parts(value, { hour: 'numeric', minute: '2-digit', hour12: true }, timeZone)
    .replace(/\s?([AP])\.?M\.?/i, (_m, ap: string) => ` ${ap.toLowerCase()}m`)
    .trim();
}

/** "Sat 14 Nov, 9:00 pm": the line under an event title on the storefront. */
export function formatEventWhen(value: string | Date, timeZone?: string): string {
  return `${formatShortDate(value, timeZone)}, ${formatShortTime(value, timeZone)}`;
}

/**
 * The website's `localSymbolFix` (web-kit format.ts): French CLDR has no rupee symbol, so Intl
 * prints "1 499 INR". The narrow symbol is used ONLY where French had nothing but the code;
 * using it everywhere would print US dollars as a bare "$", which in Quebec means Canadian.
 */
function frenchSymbolFix(currency: string): string | null {
  try {
    const own = new Intl.NumberFormat('fr-CA', { style: 'currency', currency })
      .formatToParts(0)
      .find((p) => p.type === 'currency')?.value;
    if (own !== currency) return null;
    const narrow = new Intl.NumberFormat('fr-CA', {
      style: 'currency',
      currency,
      currencyDisplay: 'narrowSymbol',
    })
      .formatToParts(0)
      .find((p) => p.type === 'currency')?.value;
    return narrow && narrow !== currency ? narrow : null;
  } catch {
    return null;
  }
}
