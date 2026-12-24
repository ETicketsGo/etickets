/**
 * "Ready to pay out" can be below zero: the organizer then OWES money. These are refunds or processing
 * fees that landed after the sales were paid, and they come off the next payout. Display only: the
 * ledger arithmetic is untouched.
 */
export const OWED_NOTE =
  'Refunds and fees that came after your sales were paid. Taken from your next payout.';

export function amountOwed(minor: number): { owes: boolean; amountMinor: number } {
  return minor < 0 ? { owes: true, amountMinor: -minor } : { owes: false, amountMinor: minor };
}
