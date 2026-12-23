import { dateOnly, type FeaturedRequestRow } from '@eticketsgo/web-kit';

/**
 * The organizer's preferred dates are calendar dates, not moments. Show them as the date they
 * were picked: in a US time zone a midnight-UTC value would otherwise read one day early.
 */
export function calendarDate(value: string | Date | null | undefined): string {
  return dateOnly(value, undefined, 'UTC');
}

/** An approved spot that is running right now and has not been ended early: it can be ended. */
export function canEndNow(
  r: Pick<FeaturedRequestRow, 'status' | 'approvedFrom' | 'approvedUntil' | 'endedAt'>,
  now: Date = new Date(),
): boolean {
  return (
    r.status === 'APPROVED' &&
    !r.endedAt &&
    !!r.approvedFrom &&
    !!r.approvedUntil &&
    new Date(r.approvedFrom).getTime() <= now.getTime() &&
    new Date(r.approvedUntil).getTime() > now.getTime()
  );
}

/** What the note on a decision is called: the approve form says Note, the reject form Reason. */
export function decisionNoteLabel(status: FeaturedRequestRow['status']): 'Note' | 'Reason' {
  return status === 'REJECTED' ? 'Reason' : 'Note';
}
