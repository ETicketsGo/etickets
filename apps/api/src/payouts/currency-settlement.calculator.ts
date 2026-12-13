/**
 * What one currency's settlement comes to, as arithmetic and nothing else.
 *
 * ── WHY THIS IS ITS OWN MODULE ─────────────────────────────────────────────────────
 * This sum decides what an organizer is paid. It lived inside `PayoutsService.settle()`, a
 * `private` method taking a `Prisma.TransactionClient`, so the only way to ask "what is this
 * organizer owed" was to open a transaction and WRITE a payout. Every read-only surface that
 * needed the same answer - a finance summary, a dashboard, a report - therefore had to re-derive
 * it, and two derivations of the same money eventually disagree.
 *
 * Extracted so that the payout-writing path and any read model call the SAME function. There is
 * one authoritative settlement calculation and this is it.
 *
 * ── WHAT THIS DELIBERATELY DOES NOT DO ─────────────────────────────────────────────
 * It is arithmetic, not policy. It does not query or write, does not read the clock or the
 * environment, does not know who is asking, and does not convert currencies. Everything it needs
 * arrives as already-fetched, already-normalised rows.
 *
 * In particular it does NOT decide eligibility. Which bookings belong in a settlement - the hold
 * period, events whose money a provider transfer has already claimed, revenue an earlier payout
 * already settled - is a question about WHICH ROWS, answered by the caller's query. Eligibility
 * and arithmetic are different concerns, and folding them together is how a rule about hold days
 * ends up buried in a sum.
 *
 * ── MONEY IS INTEGER MINOR UNITS, ALWAYS ───────────────────────────────────────────
 * Every amount in and out is an integer in the currency's minor unit. There is no division and no
 * floating point anywhere in this file, so there is nothing to round and no rounding rule to get
 * wrong.
 */

/** One currency's settlement figures. */
export interface CurrencySettlement {
  currency: string;
  gross: number;
  /** Coupon discounts, which come out of the organizer's ticket revenue. */
  discount: number;
  bookingFee: number;
  paymentFee: number;
  organizerFee: number;
  refund: number;
  net: number;
}

/**
 * Revenue already summed by the caller's query, one row per currency as the database grouped it.
 *
 * Several rows may share a currency once case is folded - a database holding both `inr` and `INR`
 * groups them separately - so the calculator adds them rather than assuming one row each.
 */
export interface SettlementRevenueRow {
  currency: string;
  subtotalMinor: number;
  discountMinor: number;
  bookingFeeMinor: number;
  paymentFeeMinor: number;
  organizerFeeMinor: number;
}

/**
 * One completed refund, in the currency of the booking it returns.
 *
 * A refund has no currency of its own, so the caller carries the booking's.
 */
export interface SettlementRefundRow {
  currency: string;
  amountMinor: number;
  /** The portion of `amountMinor` that is tax being returned. */
  taxAddedMinor: number | null;
  /**
   * The portion of `amountMinor` that is PLATFORM money - the fees a cancellation gives back.
   *
   * Optional so a caller that predates the column, or a fixture that does not care, behaves
   * exactly as before: absent reads as zero, which is what every buyer-requested refund is.
   */
  platformFeeRefundedMinor?: number | null;
  /**
   * The payment processing cost the ORGANIZER bears for this refund: the provider's actual fee
   * (its tax included) on a payment whose show the organizer cancelled. Only a CHARGED
   * `CancellationProcessingCost` sets it, and at most one refund per payment carries one (a
   * database guarantee). Use `organizerCostOf` to read it from a refund row.
   *
   * Optional and absent-means-zero, like the field above: every buyer-requested refund, every
   * refund written before this existed, and every cost not yet known reads as zero.
   */
  organizerCostMinor?: number | null;
  /**
   * The organizer's own fee (`organizerFeeMinor`) handed back on an organizer cancellation, for
   * the tickets this refund returns. It was taken off their revenue when the booking settled, so
   * it comes off their share of the refund here. Absent reads as zero (every buyer refund).
   */
  organizerFeeReturnedMinor?: number | null;
}

/**
 * The Prisma `select` that carries a refund's organizer processing cost. Every query whose rows
 * go through `organizerShareOfRefund` selects this and maps it with `organizerCostOf`, so a read
 * model cannot quietly leave the cost out and disagree with the payout ledger.
 */
export const REFUND_ORGANIZER_COST_SELECT = {
  organizerFeeReturnedMinor: true,
  processingCost: { select: { status: true, amountMinor: true } },
} as const;

/** The organizer's processing cost on one refund row: a CHARGED cost's amount, else zero. */
export function organizerCostOf(row: {
  processingCost?: { status: string; amountMinor: number | null } | null;
}): number {
  const cost = row.processingCost;
  return cost && cost.status === 'CHARGED' ? Math.max(0, cost.amountMinor ?? 0) : 0;
}

export interface CurrencySettlementInput {
  revenue: readonly SettlementRevenueRow[];
  refunds: readonly SettlementRefundRow[];
}

/**
 * The organizer's share of one refund.
 *
 * ── WHOSE MONEY A REFUND RETURNS ───────────────────────────────────────────────────
 * The ledger used to deduct the WHOLE refund from the organizer. A refund returns the ticket
 * money - which was the organizer's revenue - plus any tax that was ADDED on top of the price,
 * which the platform collected and kept to remit. Charging that tax back to the organizer takes
 * money they never received.
 *
 * Zero for an inclusive-tax market like India, where tax sits inside the ticket price and the
 * whole refund really is the organizer's. That is why the old sum was right there and wrong
 * everywhere the platform adds tax on top.
 *
 * `platformFeeRefundedMinor` comes off for the same reason, one step further out. A cancelled
 * show returns the buyer everything they paid, fees included - but the fees were never in the
 * organizer's gross (`subtotalMinor` is ticket face value; fees are borne by the customer on
 * top and only REPORTED here). Charging them back for a fee they never received would turn a
 * refund into a fine. Zero on every buyer-requested refund, so nothing else moves.
 *
 * Clamped at zero: a refund recorded as more tax than money is a data fault, and letting it go
 * negative would quietly ADD to the organizer's proceeds.
 *
 * `organizerFeeReturnedMinor` comes off too: on an organizer cancellation the platform gives up
 * its fee in every fee mode, and the part the ORGANIZER paid (`organizerFeeMinor`, taken off their
 * revenue at settlement) goes back to them with the refund. Without it an organizer in
 * ORGANIZER_PAYS would be down the platform fee on a show they refunded in full. It is taken
 * OUTSIDE the clamp, like the cost: a fee larger than the ticket (a Rs 4 ticket with a Rs 5.18
 * fee) must still come back whole, so the share can go below zero - a credit for the fee - and
 * the organizer nets exactly minus the cost in every case.
 *
 * `organizerCostMinor` is then ADDED, outside the clamp. When the organizer cancels, the buyer gets
 * every fee back and the platform gives up its own booking fee, but the payment provider keeps its
 * processing fee (and its tax) on the refund. Owner policy (2026-12-12): the organizer bears that
 * actual cost. Adding it here, rather than as a second deduction somewhere else, keeps ONE rule:
 * the payout, its allocations, the finance reads and the reports all take the same figure off.
 *
 * Exported because allocations have to attribute this SAME share to the individual booking a
 * refund returns. A second copy of the clamp would be a second rounding rule, and the allocation
 * sum would stop matching the payout it is supposed to explain.
 */
export function organizerShareOfRefund(row: SettlementRefundRow): number {
  return (
    Math.max(0, row.amountMinor - (row.taxAddedMinor ?? 0) - (row.platformFeeRefundedMinor ?? 0)) -
    Math.max(0, row.organizerFeeReturnedMinor ?? 0) +
    Math.max(0, row.organizerCostMinor ?? 0)
  );
}

/**
 * What a lost chargeback takes from the organizer for one booking.
 *
 * The provider took the disputed amount back from the platform, so it comes off the organizer's
 * proceeds for that booking - but never more than is left of the sale after its refunds: the
 * organizer cannot lose more than the booking earned them, and a refund already given back is not
 * taken twice. `saleNetMinor` is the sale before deductions (ticket - discount - organizer fee),
 * `refundShareMinor` the booking's `organizerShareOfRefund` total, `lostMinor` its LOST disputes.
 *
 * Exported so the payout ledger and the reports take the SAME amount: a second copy of this clamp
 * would let a report and a payout disagree on any organizer with a lost dispute.
 */
export function organizerShareOfLostDispute(
  saleNetMinor: number,
  refundShareMinor: number,
  lostMinor: number,
): number {
  return Math.min(Math.max(0, saleNetMinor - refundShareMinor), lostMinor);
}

/**
 * One currency's settlement per currency present, sorted by currency code.
 *
 * `net = gross − discount − organizerFee − refund`.
 *
 * `bookingFee` and `paymentFee` are REPORTED and not deducted, and that is correct rather than an
 * oversight: `subtotalMinor` is the ticket face value net to the organizer, and those two are
 * borne by the customer on top of it. The fee an organizer actually bears is `organizerFeeMinor`,
 * which is deducted - the split is decided when the booking is written, so this sum needs no
 * knowledge of `FeeMode`.
 *
 * `net` is NOT clamped at zero, and that is deliberate too. A period whose refunds exceed its
 * sales owes money back, and the payout ledger records it whatever its size, because a clawback
 * nobody recorded is a clawback nobody collects. (`computeMarketplaceSplit` DOES clamp, because
 * it answers a different question: one booking's proceeds, which cannot be negative.)
 */
export function calculateCurrencySettlement(input: CurrencySettlementInput): CurrencySettlement[] {
  const refundByCurrency = new Map<string, number>();
  for (const row of input.refunds) {
    const currency = row.currency.toUpperCase();
    refundByCurrency.set(
      currency,
      (refundByCurrency.get(currency) ?? 0) + organizerShareOfRefund(row),
    );
  }

  // A currency with refunds and no revenue still settles - that is the clawback case.
  const currencies = new Set([
    ...input.revenue.map((row) => row.currency.toUpperCase()),
    ...refundByCurrency.keys(),
  ]);

  return [...currencies].sort().map((currency) => {
    const rows = input.revenue.filter((row) => row.currency.toUpperCase() === currency);
    const sum = (key: keyof Omit<SettlementRevenueRow, 'currency'>): number =>
      rows.reduce((total, row) => total + (row[key] ?? 0), 0);

    const gross = sum('subtotalMinor');
    const discount = sum('discountMinor');
    const organizerFee = sum('organizerFeeMinor');
    const refund = refundByCurrency.get(currency) ?? 0;

    return {
      currency,
      gross,
      discount,
      bookingFee: sum('bookingFeeMinor'),
      paymentFee: sum('paymentFeeMinor'),
      organizerFee,
      refund,
      net: gross - discount - organizerFee - refund,
    };
  });
}
