import { HttpStatus } from '@nestjs/common';
import {
  PHONE_PROBLEM_MESSAGES,
  parseInternationalPhone,
  parseMobileNumber,
} from '@eticketsgo/shared-types';
import { AppException, ErrorCodes } from '../common/errors';

/**
 * One canonical spelling of a mobile number.
 *
 * ── WHY THIS IS NOT `replace(/\D/g, '')` ───────────────────────────────────────────
 * A number arrives typed by a person: `90000 12345`, `+91 90000 12345`, `090000-12345`,
 * `0091 9000012345`. Every one of those is the same phone, and every one of them is a
 * different string. Storing them as typed gives one person several accounts, none of which
 * has their tickets in it — and a `@unique` column enforces nothing at all, because the
 * duplicates are not equal.
 *
 * ── WHY A DEFAULT COUNTRY, AND WHY IT IS EXPLICIT ──────────────────────────────────
 * A bare ten-digit number has no country in it. Assuming India is right for the launch
 * market and wrong the day somebody signs in from anywhere else, so the assumption is named
 * here rather than buried: anything already carrying a `+` is taken at its word, and only a
 * bare national number gets the default prefix.
 */

export function normalisePhone(input: string): string {
  // The one normaliser, shared with the storefront (@eticketsgo/shared-types phone-number.ts).
  const parsed = parseInternationalPhone(input);
  if (parsed.ok) return parsed.e164;
  /*
    A bare national number does not say which country it is from, and this is the one place
    that cannot guess. It used to assume India, which is correct for the launch market and
    silently wrong everywhere else: ten digits is also the national length in the United
    States and Canada, so `4155550132` became `+914155550132` - a real Indian number
    belonging to somebody else, who then received a stranger's sign-in code. Refusing is the
    only answer that cannot send a code to the wrong person.
  */
  const message =
    parsed.problem === 'empty'
      ? 'Enter a mobile number.'
      : parsed.problem === 'no-country-code'
        ? 'Start your number with the country code, for example +91 or +1.'
        : 'That does not look like a mobile number.';
  throw new AppException(ErrorCodes.VALIDATION_FAILED, message, HttpStatus.BAD_REQUEST);
}

/**
 * The guest checkout mobile number, as E.164, or a 400 with a plain message.
 *
 * Stricter than sign-in on purpose (`parseMobileNumber`): India +91 and US/Canada +1 numbers must
 * have the shape of a real mobile, because the organizer may need to reach the buyer. No code
 * is sent to it - it is contact information, not a proof of anything.
 */
export function normaliseGuestMobile(input: string | null | undefined): string {
  const parsed = parseMobileNumber(input);
  if (parsed.ok) return parsed.e164;
  throw new AppException(
    ErrorCodes.VALIDATION_FAILED,
    PHONE_PROBLEM_MESSAGES[parsed.problem],
    HttpStatus.BAD_REQUEST,
  );
}

/** The last four digits, for telling somebody which number a code went to. */
export function maskPhone(e164: string): string {
  const digits = e164.replace(/\D/g, '');
  return digits.length <= 4 ? '••••' : `••••••${digits.slice(-4)}`;
}
