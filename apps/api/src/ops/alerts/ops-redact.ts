/*
  The redaction every ops alert value passes through. On its own so the alert builders can use
  it without importing the service (the repo forbids import cycles).
*/

const MAX_FACT_LENGTH = 300;

const EMAIL_PATTERN = /[^\s@<>"',;:]+@[^\s@<>"',;:]+\.[^\s@<>"',;:]+/g;
/** A value that is nothing but a phone number (8+ digits with the usual separators). */
const PHONE_ONLY = /^\+?[\d\s().-]{8,}$/;
/** A calendar day ("2026-12-08") has eight digits too, but it is a date, not a phone number. */
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A phone number inside prose: an international prefix and at least eight more digits. */
const PHONE_IN_TEXT = /\+\d[\d\s().-]{7,}\d/g;
/** An Indian mobile written without its +91: ten digits from 6-9, "9876543210" or "98765 43210". */
const INDIAN_MOBILE = /(?<![\w.])[6-9]\d{4}[\s-]?\d{5}(?![\w.])/g;
/** A US number written the usual ways: "(415) 555-0134", "415-555-0134", "415.555.0134". */
const US_PHONE = /(?<![\w.])\(?[2-9]\d{2}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w.])/g;

/**
 * Strips anything that could identify a customer before it goes into a log line or an email.
 *
 * The callers only pass ids, amounts and codes, so this is the second line, not the first: it
 * exists because a discrepancy's `detail` and an exception message are prose, and prose is
 * where an address slips in unnoticed.
 */
export function redactForOps(value: string): string {
  const cleaned = redactProse(value);
  return cleaned.length > MAX_FACT_LENGTH ? `${cleaned.slice(0, MAX_FACT_LENGTH)}...` : cleaned;
}

/**
 * The same stripping without the length cap, for our own guidance ("What to do"), which is
 * written in this repo and was being cut off mid-sentence at 300 characters.
 */
export function redactProse(value: string): string {
  const oneLine = value.replace(/[\r\n\t]+/g, ' ').trim();
  if (
    PHONE_ONLY.test(oneLine) &&
    !ISO_DAY.test(oneLine) &&
    (oneLine.match(/\d/g)?.length ?? 0) >= 8
  )
    return '[redacted]';
  return oneLine
    .replace(EMAIL_PATTERN, '[redacted email]')
    .replace(PHONE_IN_TEXT, '[redacted phone]')
    .replace(INDIAN_MOBILE, '[redacted phone]')
    .replace(US_PHONE, '[redacted phone]');
}
