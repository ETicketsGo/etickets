/**
 * "Ready to pay out" can be below zero: the organizer then OWES money. These are processing
 * fees on refunds of their own cancellations, which come off the next payout. Display only: the
 * ledger arithmetic is untouched.
 */
export const OWED_NOTE = 'Processing fees on refunds you gave. Taken from your next payout.';

export function amountOwed(minor: number): { owes: boolean; amountMinor: number } {
  return minor < 0 ? { owes: true, amountMinor: -minor } : { owes: false, amountMinor: minor };
}
