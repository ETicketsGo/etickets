/**
 * The pure rules of a cancellation processing cost's status, with no imports, so the payout
 * ledger can read the hold rule without depending on the refunds module. See
 * `CancellationCostService` for the whole story.
 */
export type CostBearer = 'ORGANIZER' | 'PLATFORM';
export type CostStatus = 'PENDING' | 'UNDECIDED' | 'CHARGED' | 'ABSORBED';

/** The status a cost takes for a bearer once its figure is known (or not yet). */
export function statusFor(costBearer: CostBearer | null, figureKnown: boolean): CostStatus {
  if (costBearer === null) return 'UNDECIDED';
  if (!figureKnown) return 'PENDING';
  return costBearer === 'ORGANIZER' ? 'CHARGED' : 'ABSORBED';
}

/**
 * Whether a cost holds its booking out of payouts: the organizer may owe it and the figure, or
 * the decision, is still missing. A cost ETicketsGo bears never holds the organizer's money.
 */
export function holdsBooking(row: { status: CostStatus; costBearer: CostBearer | null }): boolean {
  return row.status === 'UNDECIDED' || (row.status === 'PENDING' && row.costBearer === 'ORGANIZER');
}

/** The Prisma `where` for {@link holdsBooking}, so the payout hold and the rule cannot drift. */
export const HOLDS_BOOKING_WHERE = {
  OR: [
    { status: 'UNDECIDED' as const },
    { status: 'PENDING' as const, costBearer: 'ORGANIZER' as const },
  ],
};
