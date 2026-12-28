/**
 * The pure parts of "why are you leaving?" feedback: the reason codes people choose from, and
 * how a free-text comment is made safe to keep.
 *
 * Shared by account deletion (users/account-deletion.service.ts) and an organizer cancelling,
 * deleting or pausing an event (exit-feedback.service.ts). Both are stored as ordinary Feedback
 * rows (kinds ACCOUNT_DELETION and EVENT_CHANGE), status CLOSED: they are signals for the team,
 * not support requests waiting for an answer.
 */

/** Why somebody deleted their account. OTHER also stands in for anything unrecognised. */
export const ACCOUNT_DELETION_REASONS = [
  'NOT_USING',
  'PRIVACY',
  'TOO_MANY_EMAILS',
  'FOUND_ALTERNATIVE',
  'HARD_TO_USE',
  'OTHER',
] as const;
export type AccountDeletionReason = (typeof ACCOUNT_DELETION_REASONS)[number];

/** What the organizer did to the event. */
export const EVENT_CHANGE_ACTIONS = ['CANCEL', 'DELETE', 'PAUSE'] as const;
export type EventChangeAction = (typeof EVENT_CHANGE_ACTIONS)[number];

/** Why the organizer cancelled, deleted or paused it. */
export const EVENT_CHANGE_REASONS = [
  'LOW_SALES',
  'DATE_OR_VENUE_CHANGED',
  'PERFORMER_UNAVAILABLE',
  'WEATHER_OR_SAFETY',
  'PLATFORM_PROBLEM',
  'TEST_OR_MISTAKE',
  'OTHER',
] as const;
export type EventChangeReason = (typeof EVENT_CHANGE_REASONS)[number];

/** Comments are bounded: a reason with a sentence or two, not a document. */
export const EXIT_COMMENT_MAX = 1000;

/** A known code, OTHER for anything else, or null when nothing was chosen. */
export function normaliseReason<T extends string>(
  allowed: readonly T[],
  raw: string | null | undefined,
): T | null {
  const value = raw?.trim().toUpperCase();
  if (!value) return null;
  return (allowed as readonly string[]).includes(value) ? (value as T) : ('OTHER' as T);
}

/**
 * The comment, trimmed and bounded, with email addresses and phone-like numbers replaced.
 *
 * Somebody leaving often signs off ("call me on 98480 12345") or names an address. Neither is
 * needed to learn why they left, and for a deleted account keeping them would undo the
 * deletion. Null when nothing is left.
 */
export function scrubComment(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const text = raw
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email removed]')
    // Seven or more digits, allowing the spaces, dots, dashes and brackets people type in numbers.
    .replace(/\+?\d[\d\s().-]{5,}\d/g, (match) =>
      match.replace(/\D/g, '').length >= 7 ? '[number removed]' : match,
    )
    .trim()
    .slice(0, EXIT_COMMENT_MAX);
  return text || null;
}

/**
 * Midnight UTC of the day. A deletion's feedback is stamped with the day only, so it cannot be
 * matched to the deletion's audit row (or anything else) by its exact time.
 */
export function startOfUtcDay(at: Date): Date {
  const day = new Date(at.getTime());
  day.setUTCHours(0, 0, 0, 0);
  return day;
}
