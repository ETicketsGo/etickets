import {
  organizerShareOfRefund,
  type SettlementRefundRow,
} from '../payouts/currency-settlement.calculator';

/**
 * Completed refunds as the business reports read them: one row per distinct
 * (amount, tax added, fees returned) triple within a group, with how many refunds had it.
 *
 * ── WHY THE ROWS ARE GROUPED BY THE THREE AMOUNTS ──────────────────────────────────
 * The organizer's share of a refund is `organizerShareOfRefund`, which clamps each refund at zero.
 * A clamp does not survive a SUM: two refunds summed first and clamped after can differ from the
 * two clamped and then summed. Grouping on the exact three amounts keeps the query small and the
 * arithmetic exact, because a share times a positive count is the share of the amounts times the
 * count (`max(0, n*x) = n*max(0, x)` for n > 0).
 */
export interface ReportRefundRow {
  amount: bigint | number;
  taxadded: bigint | number | null;
  feesreturned: bigint | number | null;
  refunds: bigint | number;
}

/** What completed refunds returned, split by whose money it was. */
export interface RefundSplit {
  /**
   * The part that came out of the organizer's ticket sales: `organizerShareOfRefund`, the same
   * function a payout settles with. This is what a report takes off gross sales.
   */
  ticketRefundsMinor: number;
  /**
   * Booking fees and payment processing returned to the buyer on a cancellation
   * (`platformFeeRefundedMinor`). Never in gross sales, so never taken off net. Any tax charged
   * on those fees is inside this figure: the refund row does not record it separately.
   */
  feesGivenBackMinor: number;
  /** Tax that was ADDED on top of the price (US sales tax) and returned (`taxAddedMinor`). */
  taxGivenBackMinor: number;
  /**
   * Everything returned to buyers. Equals ticket + fees + tax given back, except for a refund
   * recorded as more tax and fees than money, which `organizerShareOfRefund` clamps at zero.
   */
  refundedToBuyersMinor: number;
}

export const emptyRefundSplit = (): RefundSplit => ({
  ticketRefundsMinor: 0,
  feesGivenBackMinor: 0,
  taxGivenBackMinor: 0,
  refundedToBuyersMinor: 0,
});

/**
 * The grouped row as one settlement refund row: each amount times the count.
 *
 * Exact, not an approximation - see `ReportRefundRow`. Lets a report hand the calculator the
 * same rows a payout would, without fetching every refund.
 */
export function toSettlementRefundRow(currency: string, row: ReportRefundRow): SettlementRefundRow {
  const n = Number(row.refunds);
  return {
    currency,
    amountMinor: Number(row.amount) * n,
    taxAddedMinor: Number(row.taxadded ?? 0) * n,
    platformFeeRefundedMinor: Number(row.feesreturned ?? 0) * n,
  };
}

/** Add one grouped refund row to a running split. */
export function addRefund(split: RefundSplit, row: ReportRefundRow): void {
  const settlementRow = toSettlementRefundRow('', row);
  split.ticketRefundsMinor += organizerShareOfRefund(settlementRow);
  split.feesGivenBackMinor += settlementRow.platformFeeRefundedMinor ?? 0;
  split.taxGivenBackMinor += settlementRow.taxAddedMinor ?? 0;
  split.refundedToBuyersMinor += settlementRow.amountMinor;
}
