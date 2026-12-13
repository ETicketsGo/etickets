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
  /** The payment fee charged to the buyer: our ESTIMATE of the provider's fee. */
  paymentFeeMinor?: number;
  /** The provider's actual fee, when recorded on the payment. */
  processingFeeMinor?: number | null;
}

/**
 * What the organizer will pay in payment processing if they cancel: the fee the payment provider
 * keeps on each paid online booking, charged once per payment, in EVERY fee mode. And what comes
 * back to them: the platform fee they paid themselves on those bookings (absorb or shared mode).
 *
 * Every paid online booking is counted, including one already partly refunded: if the rest of it
 * is refunded because of the cancellation, the provider's fee on its payment is the organizer's.
 *
 * `estimated` is true when any figure is not final: the provider's actual fee is not recorded yet
 * (the payment fee the buyer was charged stands in for it), or a booking was already partly
 * refunded (whether, and how much of, its fee comes back depends on what is refunded later). What
 * is finally charged is always the provider's own figure (`CancellationCostService`).
 */
export interface ProcessingCostPreview {
  count: number;
  totals: CurrencyTotal[];
  estimated: boolean;
  /** The organizer's own platform fee on these bookings, handed back on their cancellation. */
  organizerFeesBack?: CurrencyTotal[];
  /** Of `count`, bookings already partly refunded before the cancellation. */
  partlyRefunded?: number;
}

export function processingCostPreview(bookings: CancelImpactBooking[]): ProcessingCostPreview {
  const charged = bookings.filter((b) => b.paymentMethod !== 'CASH' && b.totalMinor > 0);
  let estimated = false;
  const rows = charged.map((b) => {
    const actual = b.processingFeeMinor;
    if (actual === null || actual === undefined) estimated = true;
    return { currency: b.currency, amountMinor: actual ?? b.paymentFeeMinor ?? 0 };
  });
  const partlyRefunded = charged.filter((b) => b.refundCount > 0).length;
  if (partlyRefunded > 0) estimated = true;
  return {
    count: charged.length,
    totals: totalsByCurrency(rows).filter((t) => t.amountMinor > 0),
    estimated,
    organizerFeesBack: totalsByCurrency(
      charged.map((b) => ({ currency: b.currency, amountMinor: b.organizerFeeMinor ?? 0 })),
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
