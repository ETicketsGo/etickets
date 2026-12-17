/**
 * Whether a booking's show was called off, and where its money stands — the read model every
 * buyer-facing booking view (website, guest link, Android app) shows.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
 * Cancelling a show does not touch the booking or its tickets: they stay CONFIRMED and ACTIVE
 * until the organizer's refund runs. Every buyer screen read only those two statuses, so a
 * cancelled show still showed a valid ticket and "Ask for a refund". The cancellation is a fact
 * about the SHOW (or the whole event), the refund is a fact about the MONEY, and the buyer is
 * told both, separately: "Show cancelled" and "Refund: requested".
 *
 * Nothing here changes a stored status. It reads them.
 */

/** Which thing was cancelled: the one date (show) or the whole event. */
export type ShowCancellationScope = 'SHOW' | 'EVENT';

/**
 * Where the buyer's money stands on a cancelled show.
 *
 * - NOT_STARTED: no refund has been opened yet.
 * - REQUESTED: a refund is open and waiting for the organizer to approve it.
 * - IN_PROGRESS: approved and being sent (or being retried after a failed attempt).
 * - REFUNDED: the money has been returned (online refund completed, or cash handed back).
 * - NOT_DUE: nothing was paid (a free booking, or one never paid for), so nothing to give back.
 */
export type ShowRefundState = 'NOT_STARTED' | 'REQUESTED' | 'IN_PROGRESS' | 'REFUNDED' | 'NOT_DUE';

export interface ShowCancellation {
  scope: ShowCancellationScope;
  refund: ShowRefundState;
}

export interface ShowCancellationFacts {
  session: {
    status?: string | null;
    /** When the show ends (or starts, when the end is not known). */
    endsAt?: Date | string | null;
    startsAt?: Date | string | null;
  } | null;
  event: { status?: string | null; cancelledAt?: Date | string | null } | null;
}

const time = (v: Date | string | null | undefined): number | null => {
  if (v === null || v === undefined) return null;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? ms : null;
};

/**
 * Which cancellation applies to this show, or null when it goes ahead.
 *
 * A cancelled SESSION is always cancelled. A cancelled EVENT cancels the dates still to come
 * (`events.service.ts` cancels those sessions one by one), but a date that had already ENDED
 * when the event was cancelled did happen, and its booking is not "cancelled". A date running
 * at that moment is: the gate refuses it (see checkins.service.ts), so the buyer is told too.
 */
export function showCancellationScope(facts: ShowCancellationFacts): ShowCancellationScope | null {
  const sessionStatus = (facts.session?.status ?? '').toUpperCase();
  if (sessionStatus === 'CANCELLED') return 'SHOW';
  if ((facts.event?.status ?? '').toUpperCase() !== 'CANCELLED') return null;
  if (sessionStatus === 'COMPLETED') return null;
  const cancelledAt = time(facts.event?.cancelledAt);
  const ended = time(facts.session?.endsAt) ?? time(facts.session?.startsAt);
  if (cancelledAt !== null && ended !== null && ended <= cancelledAt) return null;
  return 'EVENT';
}

/**
 * Whether the gate must refuse a ticket for this show. Stricter than the display rule: any
 * cancelled session, or any session of a cancelled event, admits nobody.
 */
export function showRefusesEntry(facts: {
  sessionStatus?: string | null;
  eventStatus?: string | null;
}): boolean {
  return (
    (facts.sessionStatus ?? '').toUpperCase() === 'CANCELLED' ||
    (facts.eventStatus ?? '').toUpperCase() === 'CANCELLED'
  );
}

export interface ShowRefundFacts {
  booking: {
    status: string;
    totalMinor: number;
    paymentMethod?: string | null;
    cashReturnedAt?: Date | string | null;
  };
  /** The booking's refunds, any order. Only the status is read. */
  refunds: { status: string }[];
}

/** Where the money stands for a booking on a cancelled show. See `ShowRefundState`. */
export function showRefundState({ booking, refunds }: ShowRefundFacts): ShowRefundState {
  const bookingStatus = booking.status.toUpperCase();
  if (bookingStatus === 'REFUNDED') return 'REFUNDED';
  if (booking.totalMinor <= 0) return 'NOT_DUE';
  // Cash never passed through the platform: the organizer hands it back and records it.
  if ((booking.paymentMethod ?? '').toUpperCase() === 'CASH') {
    return booking.cashReturnedAt ? 'REFUNDED' : 'NOT_STARTED';
  }
  // A hold that was never paid for (still waiting, lapsed) has no money to return.
  if (bookingStatus === 'PENDING_PAYMENT' || bookingStatus === 'EXPIRED') return 'NOT_DUE';
  const statuses = refunds.map((r) => r.status.toUpperCase());
  if (statuses.some((s) => s === 'APPROVED' || s === 'PROCESSING' || s === 'FAILED')) {
    return 'IN_PROGRESS';
  }
  if (statuses.includes('REQUESTED')) return 'REQUESTED';
  // A booking part-refunded earlier (one ticket given back) still has money to come back.
  if (statuses.includes('COMPLETED') && bookingStatus !== 'PARTIALLY_REFUNDED') return 'REFUNDED';
  // An online booking is CANCELLED without a refund only when it was never paid (a paid one is
  // REFUNDED); cash, which is voided to CANCELLED, was answered above.
  if (bookingStatus === 'CANCELLED') return 'NOT_DUE';
  return 'NOT_STARTED';
}

/** The whole read model: null when the show goes ahead. */
export function showCancellation(
  facts: ShowCancellationFacts & ShowRefundFacts,
): ShowCancellation | null {
  const scope = showCancellationScope(facts);
  return scope ? { scope, refund: showRefundState(facts) } : null;
}
