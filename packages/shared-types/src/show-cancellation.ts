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
    /** When this one date was cancelled, if it was. */
    cancelledAt?: Date | string | null;
  } | null;
  event: { status?: string | null; cancelledAt?: Date | string | null } | null;
}

const time = (v: Date | string | null | undefined): number | null => {
  if (v === null || v === undefined) return null;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? ms : null;
};

/**
 * Whether the EVENT was cancelled. Its status says so until it is archived; `cancelledAt` is
 * set once by the cancellation and survives the archive, so an archived cancelled event stays
 * cancelled (and its code does not come back).
 */
export function eventWasCancelled(
  event: { status?: string | null; cancelledAt?: Date | string | null } | null | undefined,
): boolean {
  return (event?.status ?? '').toUpperCase() === 'CANCELLED' || time(event?.cancelledAt) !== null;
}

/**
 * Which cancellation applies to this show, or null when it goes ahead.
 *
 * A cancelled SESSION is always cancelled. A cancelled EVENT cancels the dates still to come
 * (`events.service.ts` cancels those sessions one by one), but a date that had already ENDED
 * when the event was cancelled did happen, and its booking is not "cancelled". A date running
 * at that moment is: the gate refuses it (see checkins.service.ts), so the buyer is told too.
 *
 * An event cancelled before `cancelledAt` was recorded has no time to compare with. Then only
 * a date that has not ended yet (`now`) is called cancelled: a past date most likely happened,
 * and calling it cancelled would tell a buyer who went that their show was called off.
 */
export function showCancellationScope(
  facts: ShowCancellationFacts,
  now: number = Date.now(),
): ShowCancellationScope | null {
  const sessionStatus = (facts.session?.status ?? '').toUpperCase();
  if (sessionStatus === 'CANCELLED') return 'SHOW';
  if (!eventWasCancelled(facts.event)) return null;
  if (sessionStatus === 'COMPLETED') return null;
  const ended = time(facts.session?.endsAt) ?? time(facts.session?.startsAt);
  const cutoff = time(facts.event?.cancelledAt) ?? now;
  if (ended !== null && ended <= cutoff) return null;
  return 'EVENT';
}

/**
 * Whether the gate must refuse a ticket for this show. Stricter than the display rule: any
 * cancelled session, or any session of a cancelled event (archived or not), admits nobody.
 */
export function showRefusesEntry(facts: {
  sessionStatus?: string | null;
  eventStatus?: string | null;
  eventCancelledAt?: Date | string | null;
}): boolean {
  return (
    (facts.sessionStatus ?? '').toUpperCase() === 'CANCELLED' ||
    eventWasCancelled({ status: facts.eventStatus, cancelledAt: facts.eventCancelledAt })
  );
}

/**
 * When this show stopped admitting: the session's own cancellation, else the event's. Null when
 * the show goes ahead or the time was never recorded.
 */
export function showCancelledAt(facts: {
  sessionStatus?: string | null;
  sessionCancelledAt?: Date | string | null;
  eventStatus?: string | null;
  eventCancelledAt?: Date | string | null;
}): Date | null {
  const times: number[] = [];
  if ((facts.sessionStatus ?? '').toUpperCase() === 'CANCELLED') {
    const t = time(facts.sessionCancelledAt);
    if (t !== null) times.push(t);
  }
  if (eventWasCancelled({ status: facts.eventStatus, cancelledAt: facts.eventCancelledAt })) {
    const t = time(facts.eventCancelledAt);
    if (t !== null) times.push(t);
  }
  return times.length ? new Date(Math.min(...times)) : null;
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
  now: number = Date.now(),
): ShowCancellation | null {
  const scope = showCancellationScope(facts, now);
  return scope ? { scope, refund: showRefundState(facts) } : null;
}
