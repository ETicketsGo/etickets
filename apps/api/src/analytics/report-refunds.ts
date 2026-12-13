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
   * The rest: booking fees, payment processing and any tax added on top, returned to the buyer on
   * a cancellation. None of it was ever in gross sales, so none of it comes off net.
   */
  feeRefundsMinor: number;
  /** Everything returned to buyers. Always `ticketRefundsMinor + feeRefundsMinor`. */
  refundedToBuyersMinor: number;
}

export const emptyRefundSplit = (): RefundSplit => ({
  ticketRefundsMinor: 0,
  feeRefundsMinor: 0,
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
  const ticket = organizerShareOfRefund(settlementRow);
  split.ticketRefundsMinor += ticket;
  split.feeRefundsMinor += settlementRow.amountMinor - ticket;
  split.refundedToBuyersMinor += settlementRow.amountMinor;
}
