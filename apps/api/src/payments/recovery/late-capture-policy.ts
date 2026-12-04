/**
 * Whether a booking that ended before its payment arrived can be put back with that payment.
 *
 * Pure: every input is passed in, so each rule is a unit test (`late-capture-policy.spec.ts`).
 *
 * ── THE RULE ────────────────────────────────────────────────────────────────────────
 * A restore is a promise that the buyer gets exactly what they paid for, at the price they
 * paid, for a show that is still happening, without anybody else losing a ticket. Anything we
 * cannot GUARANTEE refuses the restore and the buyer is refunded in full instead. A refund is
 * always correct; a wrong restore oversells a show or issues a second set of tickets.
 *
 * Refused, with the reason a person reads:
 *   - not EXPIRED (a buyer who cancelled chose not to have it; a confirmed one is a duplicate);
 *   - reserved seating: the seats a booking held are not stored once released, so the same
 *     seats cannot be guaranteed;
 *   - add-ons or a limited fee policy: their stock or count was returned and is not re-taken;
 *   - the amount or currency paid differs from the booking's total;
 *   - the payment was not made on this booking's own checkout order;
 *   - the show is not scheduled, has started or starts within RESTORE_CUTOFF_MS;
 *   - the event is not published;
 *   - the buyer already holds a newer booking for the same show (they re-booked and paid).
 * Stock is checked by the restore itself, atomically, and refuses the same way.
 */
export const RESTORE_CUTOFF_MS = 30 * 60_000;

export interface RestoreFacts {
  bookingStatus: string;
  seatBased: boolean;
  hasAddOns: boolean;
  feePolicyId: string | null;
  totalMinor: number;
  currency: string;
  bookingOrderId: string | null;
  sessionStatus: string | null;
  sessionStartsAt: Date | null;
  eventStatus: string | null;
  /** Live (paid or awaiting payment) bookings by the same buyer for the same show, made later. */
  newerBookingsBySameBuyer: number;
}

export interface CaptureFacts {
  amountMinor: number;
  currency: string;
  orderId: string | null;
}

export type RestoreDecision = { restorable: true } | { restorable: false; reason: string };

export function restoreDecision(
  b: RestoreFacts,
  c: CaptureFacts,
  now: Date = new Date(),
): RestoreDecision {
  const no = (reason: string): RestoreDecision => ({ restorable: false, reason });
  if (b.bookingStatus !== 'EXPIRED') {
    return no(`the booking is ${b.bookingStatus.toLowerCase()}, not expired`);
  }
  if (b.seatBased) {
    return no('it had reserved seats, and the same seats cannot be guaranteed once released');
  }
  if (b.hasAddOns) return no('it included add-ons, whose stock is not re-reserved');
  if (b.feePolicyId) return no('it was priced under a limited fee policy');
  if (c.amountMinor !== b.totalMinor) {
    return no(`the amount paid (${c.amountMinor}) is not the booking total (${b.totalMinor})`);
  }
  if (c.currency.toUpperCase() !== b.currency.toUpperCase()) {
    return no(`the currency paid (${c.currency}) is not the booking's (${b.currency})`);
  }
  if (!b.bookingOrderId || !c.orderId || b.bookingOrderId !== c.orderId) {
    return no("the payment was not made on this booking's own checkout order");
  }
  if (b.sessionStatus !== 'SCHEDULED') {
    return no(`the show is ${String(b.sessionStatus ?? 'missing').toLowerCase()}`);
  }
  if (!b.sessionStartsAt || b.sessionStartsAt.getTime() - now.getTime() < RESTORE_CUTOFF_MS) {
    return no('the show has started or starts within 30 minutes');
  }
  if (b.eventStatus !== 'PUBLISHED') {
    return no(`the event is ${String(b.eventStatus ?? 'missing').toLowerCase()}`);
  }
  if (b.newerBookingsBySameBuyer > 0) {
    return no('the buyer has since booked this show again');
  }
  return { restorable: true };
}

/** A provider refund, reduced to what deciding needs. */
export interface ObservedRefund {
  refundRef: string;
  amountMinor: number;
  status: 'COMPLETED' | 'PROCESSING' | 'FAILED';
  idempotencyKey: string | null;
}

export type RefundPicture =
  /** Nothing live at the provider. `ownFailed` when OUR current key's refund was refused. */
  | { kind: 'NONE'; ownFailed: ObservedRefund | null }
  /** Live refunds covering exactly the captured amount. */
  | { kind: 'COVERED'; processed: boolean; refundRef: string; refundedMinor: number }
  /** Live refunds that do not add up to the captured amount. A person must look. */
  | { kind: 'MISMATCH'; refundedMinor: number; reason: string };

/**
 * Judge a payment's refunds at the provider against the capture.
 *
 * Unlike a ticket refund, a late capture belongs wholly to nobody: the booking never applied
 * it, so ANY live refund on the payment - ours by key, or one made by hand in the provider
 * dashboard - is a refund of this money. That is what lets a dashboard refund be recognised
 * and never sent again.
 */
export function judgeRefunds(
  refunds: readonly ObservedRefund[],
  capturedMinor: number,
  currentKey: string | null,
): RefundPicture {
  const live = refunds.filter((r) => r.status !== 'FAILED');
  if (live.length === 0) {
    const ownFailed =
      (currentKey &&
        refunds.find((r) => r.idempotencyKey === currentKey && r.status === 'FAILED')) ||
      null;
    return { kind: 'NONE', ownFailed };
  }
  const refundedMinor = live.reduce((s, r) => s + r.amountMinor, 0);
  if (refundedMinor !== capturedMinor) {
    return {
      kind: 'MISMATCH',
      refundedMinor,
      reason:
        refundedMinor > capturedMinor
          ? `The provider shows ${refundedMinor} refunded against a capture of ${capturedMinor}: more than was paid.`
          : `The provider shows ${refundedMinor} refunded of ${capturedMinor}: a partial refund was made outside this workflow. Refund the rest by hand, or confirm it is intended.`,
    };
  }
  const own = currentKey ? live.find((r) => r.idempotencyKey === currentKey) : undefined;
  return {
    kind: 'COVERED',
    processed: live.every((r) => r.status === 'COMPLETED'),
    refundRef: (own ?? live[0]).refundRef,
    refundedMinor,
  };
}

/** The refund key: Razorpay's `receipt` holds 40 characters; a cuid makes this 32 (gen 1). */
export function lateCaptureRefundKey(lateCaptureId: string, generation: number): string {
  const stem = `etg-lc-${lateCaptureId}`;
  return generation <= 1 ? stem : `${stem}-${generation}`;
}

/** Retry delay after a provider error: 1, 2, 4 ... minutes, at most 30. */
export function backoffMs(attempts: number): number {
  return Math.min(30, 2 ** Math.max(0, attempts - 1)) * 60_000;
}
