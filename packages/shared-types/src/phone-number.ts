import { MARKETS } from './markets';

/**
 * The one rule for turning a typed phone number into E.164, used by the API and the storefront.
 *
 * Two strengths:
 * - `parseInternationalPhone`: what phone sign-in has always accepted. A `+` (or `00`) and a
 *   calling code, a known trunk `0` dropped, 8 to 15 digits. Nothing per country.
 * - `parseMobileNumber`: the guest checkout field. The same, plus the shape of a real mobile
 *   number in our two launch markets - India +91 (10 digits starting 6-9) and the US/Canada +1
 *   (10 digits, area code and exchange not starting 0 or 1) - and no letters.
 *
 * A bare national number is refused by both. Ten digits is a valid length in India AND in the
 * US, so guessing a country sends a message to a stranger (see apps/api/src/auth/phone.ts).
 */

export type PhoneParseProblem = 'empty' | 'no-country-code' | 'invalid' | 'letters';

export type PhoneParse = { ok: true; e164: string } | { ok: false; problem: PhoneParseProblem };

/** Calling codes this platform sells in, longest first so +971 is not read as +9. */
const CALLING_CODES: readonly string[] = [...new Set(MARKETS.map((m) => m.callingCode))].sort(
  (a, b) => b.length - a.length || a.localeCompare(b),
);

/**
 * Drops the domestic trunk `0` kept after a calling code (`+91 09876543210`). Only after a code
 * we sell in: a leading zero is part of some countries' numbers (Italy, +39 06...).
 */
function withoutTrunkPrefix(digits: string): string {
  for (const code of CALLING_CODES) {
    if (digits.startsWith(code) && digits[code.length] === '0') {
      return `${code}${digits.slice(code.length + 1)}`;
    }
  }
  return digits;
}

/** The sign-in rule. Separators and stray characters are ignored, as they always were. */
export function parseInternationalPhone(input: string | null | undefined): PhoneParse {
  const raw = (input ?? '').trim();
  if (!raw) return { ok: false, problem: 'empty' };
  let digits = raw.replace(/\D/g, '');
  // `00` is the other way of writing `+`.
  const international = raw.startsWith('+') || digits.startsWith('00');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (!international) return { ok: false, problem: 'no-country-code' };
  digits = withoutTrunkPrefix(digits);
  // E.164: a calling code plus subscriber number is 8 to 15 digits.
  if (digits.length < 8 || digits.length > 15) return { ok: false, problem: 'invalid' };
  return { ok: true, e164: `+${digits}` };
}

/** India mobile: 10 digits starting 6-9. */
const INDIA_MOBILE = /^[6-9]\d{9}$/;
/** NANP (US, Canada): area code and exchange never start with 0 or 1. */
const NANP = /^[2-9]\d{2}[2-9]\d{6}$/;

/** The guest checkout rule: a reachable mobile number with its country code. */
export function parseMobileNumber(input: string | null | undefined): PhoneParse {
  const raw = (input ?? '').trim();
  if (!raw) return { ok: false, problem: 'empty' };
  // Digits, spaces, brackets, dots, dashes and one leading +. "98765abc43210" is a typo, not a number.
  if (!/^\+?[\d\s().-]+$/.test(raw)) return { ok: false, problem: 'letters' };
  const parsed = parseInternationalPhone(raw);
  if (!parsed.ok) return parsed;
  const digits = parsed.e164.slice(1);
  if (digits.startsWith('91')) {
    return INDIA_MOBILE.test(digits.slice(2)) ? parsed : { ok: false, problem: 'invalid' };
  }
  if (digits.startsWith('1')) {
    return NANP.test(digits.slice(1)) ? parsed : { ok: false, problem: 'invalid' };
  }
  return parsed;
}

/** Plain words for each problem, shared so the form and the API say the same thing. */
export const PHONE_PROBLEM_MESSAGES: Readonly<Record<PhoneParseProblem, string>> = {
  empty: 'Enter a mobile number.',
  'no-country-code': 'Start your number with the country code, for example +91 or +1.',
  letters: 'Enter the number using digits only.',
  invalid: 'Enter a valid mobile number for the country you chose.',
};

/** Why this guest mobile number cannot be used, in plain words, or null when it is fine. */
export function mobileNumberProblem(input: string | null | undefined): string | null {
  const parsed = parseMobileNumber(input);
  return parsed.ok ? null : PHONE_PROBLEM_MESSAGES[parsed.problem];
}

/**
 * Show enough of a phone number that its owner recognises it: the calling code and the last
 * two digits (`+91 ******10`). Never the whole number on a guest link that may be forwarded.
 */
export function maskPhoneNumber(e164: string | null | undefined): string | null {
  const value = (e164 ?? '').trim();
  if (!/^\+\d{8,15}$/.test(value)) return null;
  const digits = value.slice(1);
  const code = CALLING_CODES.find((c) => digits.startsWith(c)) ?? '';
  const rest = digits.slice(code.length);
  return `${code ? `+${code} ` : '+'}${'*'.repeat(Math.max(0, rest.length - 2))}${rest.slice(-2)}`;
}
