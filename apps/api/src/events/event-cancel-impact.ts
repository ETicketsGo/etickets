/**
 * What cancelling an event does to money, in figures, for the organizer to read BEFORE they
 * confirm and again after.
 *
 * The cancel dialog used to say only "every paid booking gets a refund" and "give cash back at
 * the counter". An organizer with forty cash sales learned how much cash they owed only after
 * it was too late to choose a different date, and never got a list of whom to pay.
 *
 * Pure, so the rules are tested without a database. The split mirrors what the cancellation
 * actually does, booking by booking:
 *   - online and paid, with no refund yet: a refund request opens for the full amount
 *     (`openForCancelledSession` returns everything paid on a cancellation);
 *   - online and paid, with a refund already: left with that refund, as the sweep leaves it;
 *   - free: the tickets are cancelled, nothing to pay back;
 *   - cash that was taken: the booking is voided and the cash is owed back at the counter.
 *
 * And what the cancellation costs the organizer: the payment processing fee the provider keeps on
 * each online refund (`processingCostPreview`).
 */

import { PROVIDER_RATES } from '../payments/processing-fee/processing-fee-rates';
import { estimatedProviderCost, type ProviderCost } from '../payments/processing-fee/provider-cost';

/** An amount in one currency. Money in two currencies is never added together. */
export interface CurrencyTotal {
  currency: string;
  amountMinor: number;
}

export interface CancelImpactBooking {
  paymentMethod: string;
  totalMinor: number;
  currency: string;
  cashCollectedAt: Date | null;
  refundCount: number;
  /**
   * The part of the platform fee the ORGANIZER paid on this booking (ORGANIZER_PAYS / SHARED).
   * Handed back to them on their cancellation (`Refund.organizerFeeReturnedMinor`).
   */
  organizerFeeMinor?: number;
  /** The provider that took the payment, for an estimate at its published rate. */
  provider?: string | null;
  /**
   * What the provider keeps on this booking and where the figure came from (recorded, looked up,
   * estimated), as `resolveProviderCosts` found it. Absent: estimated at the published rate.
   * Never the payment fee the BUYER was charged (`Booking.paymentFeeMinor`).
   */
  providerCost?: ProviderCost | null;
  /** The booking's ticket money after its discount: what the organizer fee is spread over. */
  ticketsMinor?: number;
  /** Ticket money the BUYER already handed back on their own refunds (their fee is kept). */
  buyerRefundedTicketsMinor?: number;
  /** Organizer fee earlier organizer-cancellation refunds already handed back. */
  organizerFeeReturnedMinor?: number;
}

/**
 * The organizer fee a cancellation would still hand back on one booking: the same cumulative
 * pro-rata rule `RefundsService` applies when it writes the refund. The tickets a cancellation
 * covers are every ticket the buyer has not handed back themselves; their share of the fee, less
 * what earlier cancellation refunds already returned, never below zero or above what is left.
 */
export function organizerFeeStillBack(b: CancelImpactBooking): number {
  const fee = b.organizerFeeMinor ?? 0;
  const returned = Math.max(0, b.organizerFeeReturnedMinor ?? 0);
  if (fee <= 0) return 0;
  const tickets = b.ticketsMinor ?? 0;
  const owed =
    tickets > 0
      ? Math.round(
          (fee * Math.max(0, tickets - Math.min(tickets, b.buyerRefundedTicketsMinor ?? 0))) /
            tickets,
        )
      : fee;
  return Math.max(0, Math.min(fee - returned, owed - returned));
}

/**
 * What the organizer will pay in payment processing if they cancel: the fee the payment provider
 * keeps on each paid online booking, charged once per payment, in EVERY fee mode. And what comes
 * back to them: the platform fee they paid themselves on those bookings (absorb or shared mode).
 *
 * Every paid online booking is counted, including one already partly refunded: if the rest of it
 * is refunded because of the cancellation, the provider's fee on its payment is the organizer's.
 *
 * Each booking's fee is the provider's actual fee (recorded on the payment, or read from the
 * provider for the preview) or else an ESTIMATE at the provider's published rate; `basis` counts
 * which, and `estimateRates` names the rates behind the estimates. `estimated` is true when any
 * figure is not final: an estimate, or a booking already partly refunded (whether, and how much
 * of, its fee comes back depends on what is refunded later). What is finally charged is always
 * the provider's own figure (`CancellationCostService`).
 */
export interface ProcessingCostPreview {
  count: number;
  totals: CurrencyTotal[];
  estimated: boolean;
  /** The organizer's own platform fee on these bookings, handed back on their cancellation. */
  organizerFeesBack?: CurrencyTotal[];
  /** Of `count`, bookings already partly refunded before the cancellation. */
  partlyRefunded?: number;
  /** Of `count`: fees recorded on the payment, read from the provider, estimated, or nil. */
  basis?: { recorded: number; lookedUp: number; estimated: number; noFee: number };
  /** The published rates the estimated fees used, one short line each (empty: none estimated). */
  estimateRates?: string[];
}

export function processingCostPreview(bookings: CancelImpactBooking[]): ProcessingCostPreview {
  const charged = bookings.filter((b) => b.paymentMethod !== 'CASH' && b.totalMinor > 0);
  const basis = { recorded: 0, lookedUp: 0, estimated: 0, noFee: 0 };
  const rates = new Set<string>();
  const rows = charged.map((b) => {
    const cost =
      b.providerCost ??
      estimatedProviderCost({
        provider: b.provider ?? null,
        currency: b.currency,
        totalMinor: b.totalMinor,
      });
    if (cost.kind === 'RECORDED') basis.recorded += 1;
    else if (cost.kind === 'LOOKED_UP') basis.lookedUp += 1;
    else if (cost.kind === 'NO_FEE') basis.noFee += 1;
    else {
      basis.estimated += 1;
      if (cost.rate) rates.add(PROVIDER_RATES[cost.rate].label);
    }
    return { currency: b.currency, amountMinor: cost.amountMinor };
  });
  const partlyRefunded = charged.filter((b) => b.refundCount > 0).length;
  return {
    count: charged.length,
    totals: totalsByCurrency(rows).filter((t) => t.amountMinor > 0),
    estimated: basis.estimated > 0 || partlyRefunded > 0,
    basis,
    estimateRates: [...rates].sort(),
    organizerFeesBack: totalsByCurrency(
      charged.map((b) => ({ currency: b.currency, amountMinor: organizerFeeStillBack(b) })),
    ).filter((t) => t.amountMinor > 0),
    partlyRefunded,
  };
}

export interface CancelImpact {
  /** Dates still to come, which the cancellation cancels. */
  datesToCancel: number;
  /** Online bookings a full refund request opens for. */
  onlineRefunds: { count: number; totals: CurrencyTotal[] };
  /** Online bookings that already have a refund; it stands as it is. */
  alreadyInRefund: number;
  /** Free bookings: cancelled, nothing to give back. */
  free: number;
  /** Cash bookings whose money was taken: voided, and the cash is handed back. */
  cash: { count: number; totals: CurrencyTotal[] };
  /** The payment processing the organizer pays for cancelling. See `processingCostPreview`. */
  processingCost: ProcessingCostPreview;
}

/** Sums by currency, largest first, so the headline currency leads. */
export function totalsByCurrency(rows: { currency: string; amountMinor: number }[]) {
  const by = new Map<string, number>();
  for (const r of rows) by.set(r.currency, (by.get(r.currency) ?? 0) + r.amountMinor);
  return [...by.entries()]
    .map(([currency, amountMinor]) => ({ currency, amountMinor }))
    .sort((a, b) => b.amountMinor - a.amountMinor || a.currency.localeCompare(b.currency));
}

export function cancelImpact(datesToCancel: number, bookings: CancelImpactBooking[]): CancelImpact {
  const online = bookings.filter(
    (b) => b.paymentMethod !== 'CASH' && b.totalMinor > 0 && b.refundCount === 0,
  );
  const cash = bookings.filter(
    (b) => b.paymentMethod === 'CASH' && b.cashCollectedAt !== null && b.totalMinor > 0,
  );
  return {
    datesToCancel,
    onlineRefunds: {
      count: online.length,
      totals: totalsByCurrency(
        online.map((b) => ({ currency: b.currency, amountMinor: b.totalMinor })),
      ),
    },
    alreadyInRefund: bookings.filter(
      (b) => b.paymentMethod !== 'CASH' && b.totalMinor > 0 && b.refundCount > 0,
    ).length,
    free: bookings.filter((b) => b.totalMinor === 0).length,
    cash: {
      count: cash.length,
      totals: totalsByCurrency(
        cash.map((b) => ({ currency: b.currency, amountMinor: b.totalMinor })),
      ),
    },
    processingCost: processingCostPreview(bookings),
  };
}

/** The fee-back facts of one booking from its standing refunds (see `organizerFeeStillBack`). */
export function feeBackFacts(
  subtotalMinor: number,
  discountMinor: number,
  refunds: {
    amountMinor: number;
    taxAddedMinor: number | null;
    sessionCancelled: boolean;
    organizerFeeReturnedMinor: number;
  }[],
): Pick<
  CancelImpactBooking,
  'ticketsMinor' | 'buyerRefundedTicketsMinor' | 'organizerFeeReturnedMinor'
> {
  return {
    ticketsMinor: Math.max(0, subtotalMinor - discountMinor),
    // A buyer refund returns ticket money and its added tax; the fees stay with it.
    buyerRefundedTicketsMinor: refunds
      .filter((r) => !r.sessionCancelled)
      .reduce((t, r) => t + Math.max(0, r.amountMinor - (r.taxAddedMinor ?? 0)), 0),
    organizerFeeReturnedMinor: refunds.reduce((t, r) => t + r.organizerFeeReturnedMinor, 0),
  };
}
