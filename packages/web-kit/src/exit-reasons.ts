/**
 * The words for the optional "why?" answers. The API stores codes; every screen that shows
 * them (organizer dialogs, the admin Feedback page) uses these labels. ASCII only.
 */
export const ACCOUNT_DELETION_REASON_LABELS: Record<string, string> = {
  NOT_USING: 'I do not use it any more',
  PRIVACY: 'Privacy concerns',
  TOO_MANY_EMAILS: 'Too many emails',
  FOUND_ALTERNATIVE: 'I use another app or site',
  HARD_TO_USE: 'It was hard to use',
  OTHER: 'Something else',
};

export const EVENT_CHANGE_REASON_LABELS: Record<string, string> = {
  LOW_SALES: 'Not enough tickets sold',
  DATE_OR_VENUE_CHANGED: 'Date or venue changed',
  PERFORMER_UNAVAILABLE: 'Performer or speaker cannot make it',
  WEATHER_OR_SAFETY: 'Weather or safety',
  PLATFORM_PROBLEM: 'Problem with ETicketsGo',
  TEST_OR_MISTAKE: 'It was a test or a mistake',
  OTHER: 'Something else',
};

export const EVENT_CHANGE_ACTION_LABELS: Record<string, string> = {
  CANCEL: 'Cancelled',
  DELETE: 'Deleted',
  PAUSE: 'Paused',
};

/** A code in words; an unknown code is shown as sent rather than hidden. */
export function reasonLabel(labels: Record<string, string>, code: string): string {
  return labels[code] ?? code;
}
