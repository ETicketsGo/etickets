import type { Prisma } from '@prisma/client';
import { BookingStatus, PaymentStatus } from '@eticketsgo/shared-types';
import type { AddOnInventoryService } from '../commerce/addon-inventory.service';
import type { InventoryService } from './inventory.service';
import { releaseFeePolicyRedemption } from '../pricing/fee-policy-redemption';

/** The parts of an unpaid booking needed to give its stock back. */
export interface PendingBookingToExpire {
  id: string;
  eventSessionId: string;
  holdExpiresAt: Date;
  /** Settled when the booking was created; the release must use the strategy the hold used. */
  seatBased: boolean;
  items: { ticketTypeId: string | null; addOnId: string | null; quantity: number }[];
  /**
   * The platform fee policy the hold was priced under, if any. A limited policy reserved one
   * of its orders at the hold, and gets it back here. Every caller passes the whole booking row
   * (`include`, not `select`), which carries it.
   */
  feePolicyId?: string | null;
}

type ReleaseDeps = { inventory: InventoryService; addOnInventory: AddOnInventoryService };

/** The `failureCode` a checkout gets when the provider confirmed nobody paid it. */
export const CHECKOUT_ABANDONED = 'CHECKOUT_ABANDONED';

/**
 * The `failureCode` of a checkout the buyer cancelled, once the provider confirmed nobody paid
 * it. A string, not an enum value: `failureCode` is free text, so no migration is needed.
 */
export const CHECKOUT_CANCELLED = 'CHECKOUT_CANCELLED';

/** The `failureCode` the confirm path writes when a capture lands on an unpayable booking. */
const CAPTURED_ON_UNPAYABLE_BOOKING = 'CAPTURED_ON_UNPAYABLE_BOOKING';

/**
 * Proof, from the provider, that a checkout the buyer opened was never paid.
 *
 * Only `PendingPaymentRecoveryService.guardExpiry` produces it, and only after it shut the
 * checkout (where the provider can) and the provider listed the order's payments with none
 * settled, authorized or still in progress. An expired hold on its own is NOT this proof: a
 * webhook can be late or rejected, which is the 2026-10-06 incident. Without it, a payment
 * already in PROCESSING is left exactly as it is.
 */
export interface AbandonedCheckoutEvidence {
  provider: string;
  providerOrderId: string;
  /** When the provider was asked. */
  checkedAt: Date;
}

/**
 * Expire one unpaid booking and return what it held — exactly once.
 *
 * ── WHY THE STATUS CHANGE COMES FIRST, AND IS CONDITIONAL ─────────────────────────────
 * This used to read the stale bookings OUTSIDE the transaction and then, inside it, release
 * the stock and write EXPIRED by id with no check on what the booking had become meanwhile.
 * Two sweeps run concurrently as a matter of course — the worker every minute, and every
 * `create()` on every replica — so both could release the same hold, decrementing
 * `quantityHeld` twice and letting the counter sell stock that was still held by somebody
 * else. Worse, a booking CONFIRMED by a late webhook between the read and the release was
 * overwritten to EXPIRED with its seats handed back: paid tickets for resold seats.
 *
 * The claim is now the first statement: a single conditional UPDATE that only matches a
 * booking still awaiting payment (and, for a sweep, still lapsed). Postgres serialises the
 * row, so a concurrent sweep or confirmation that got there first leaves this one matching
 * nothing, and nothing else here runs. Only the transaction that actually moved the booking
 * releases its stock.
 *
 * `lapsedBefore` is omitted when the booking is being expired for a reason other than its
 * timer — a cancelled show — and given when it is a sweep, so a hold extended after the
 * sweep read it is left alone.
 *
 * `abandoned` is the provider's word that the checkout the buyer opened was never paid; with
 * it, that checkout's PROCESSING payment is closed as FAILED / CHECKOUT_ABANDONED in this same
 * transaction. Without it, only a payment that never reached the gateway is closed.
 *
 * Returns whether this call expired the booking.
 */
export async function expirePendingBooking(
  tx: Prisma.TransactionClient,
  booking: PendingBookingToExpire,
  deps: ReleaseDeps,
  lapsedBefore?: Date,
  abandoned?: AbandonedCheckoutEvidence,
): Promise<boolean> {
  return releasePendingBooking(tx, booking, deps, BookingStatus.EXPIRED, lapsedBefore, abandoned);
}

/**
 * Cancel one unpaid booking at its buyer's request and return what it held — exactly once.
 *
 * The same claim-first release as expiry, ending CANCELLED rather than EXPIRED so the buyer's
 * history says they let it go rather than that it ran out. There is no `lapsedBefore`: the
 * buyer may cancel at any point while the booking still awaits payment, and a double-click, a
 * sweep or a confirmation that got there first leaves this call claiming nothing.
 *
 * `noPayment` is the provider's word, asked just before this, that nobody paid the checkout the
 * buyer opened; with it, that payment is closed as FAILED / CHECKOUT_CANCELLED in this same
 * transaction. Without it (no gateway reached, or the provider gave no definite answer) a
 * payment already at the gateway is left open for `CancelledCheckoutResolverService`.
 *
 * Returns whether this call cancelled the booking.
 */
export async function cancelPendingBooking(
  tx: Prisma.TransactionClient,
  booking: PendingBookingToExpire,
  deps: ReleaseDeps,
  noPayment?: AbandonedCheckoutEvidence,
): Promise<boolean> {
  return releasePendingBooking(tx, booking, deps, BookingStatus.CANCELLED, undefined, noPayment);
}

async function releasePendingBooking(
  tx: Prisma.TransactionClient,
  booking: PendingBookingToExpire,
  deps: ReleaseDeps,
  outcome: typeof BookingStatus.EXPIRED | typeof BookingStatus.CANCELLED,
  lapsedBefore?: Date,
  abandoned?: AbandonedCheckoutEvidence,
): Promise<boolean> {
  const claimed = await tx.booking.updateMany({
    where: {
      id: booking.id,
      status: BookingStatus.PENDING_PAYMENT,
      ...(lapsedBefore ? { holdExpiresAt: { lt: lapsedBefore } } : {}),
    },
    data: { status: outcome, cancelledAt: new Date() },
  });
  if (claimed.count !== 1) return false;

  /*
    The strategy follows the booking's own `seatBased`, the same one confirmation and refund
    use. Choosing it by experience type meant a seated concert's abandoned checkout was
    released as general admission: the counters moved and the ShowSeat rows stayed HELD
    against a dead booking for ever.
  */
  const strategy = deps.inventory.forSeating(booking.seatBased);
  // Ticket holds (direct + bundle ticket components) vs add-on holds (v1.3).
  const ticketLines = booking.items
    .filter((i) => i.ticketTypeId)
    .map((i) => ({ ticketTypeId: i.ticketTypeId as string, quantity: i.quantity }));
  const addOnLines = booking.items
    .filter((i) => i.addOnId)
    .map((i) => ({ addOnId: i.addOnId as string, quantity: i.quantity }));

  if (ticketLines.length > 0) {
    await strategy.release(tx, {
      eventSessionId: booking.eventSessionId,
      bookingId: booking.id,
      holdExpiresAt: booking.holdExpiresAt,
      lines: ticketLines,
    });
  }
  if (addOnLines.length > 0) {
    await deps.addOnInventory.release(tx, addOnLines);
  }
  await tx.payment.updateMany({
    where: { bookingId: booking.id, status: PaymentStatus.REQUIRES_PAYMENT },
    data: { status: PaymentStatus.FAILED },
  });
  /*
    A checkout the buyer OPENED is closed only on the provider's word. Before 2026-12, every
    abandoned gateway checkout stayed PROCESSING for ever (eight such rows on production),
    because this only closed REQUIRES_PAYMENT. It must not close them on the expiry alone:
    the hold lapsing says nothing about whether the provider took money.

    Conditional on the exact order the provider was asked about, so a payment that moved on
    (a new order, a late confirmation) is not touched. A capture that still arrives later
    goes through `recordUnappliedCapture` and the late-capture workflow, which key on the
    provider's ids and never on this status.
  */
  if (abandoned) {
    await closeCheckoutWithNoPayment(
      tx,
      booking.id,
      abandoned,
      outcome === BookingStatus.CANCELLED ? 'CANCELLED' : 'EXPIRED',
    );
  }
  // Only the transaction that won the claim above reaches here, so this runs exactly once.
  if (booking.feePolicyId) await releaseFeePolicyRedemption(tx, booking.feePolicyId);
  return true;
}

/**
 * Close a checkout the provider says nobody paid, and audit it. Returns whether it changed.
 *
 * Shared by expiry, the buyer's cancel and `CancelledCheckoutResolverService`, so the three
 * cannot close a payment differently. Conditional on the exact provider order that was asked
 * about, so a payment that moved on (a new order, a confirmation) is never touched.
 *
 * `EXPIRED` (the #700 behaviour, unchanged): only PROCESSING closes, as CHECKOUT_ABANDONED.
 * `CANCELLED`: PROCESSING or AUTHORIZED closes, as CHECKOUT_CANCELLED, and never a payment the
 * confirm path has already marked as captured on this unpayable booking: that money is the
 * late-capture workflow's to refund, and its record must not be overwritten.
 */
export async function closeCheckoutWithNoPayment(
  tx: Prisma.TransactionClient,
  bookingId: string,
  evidence: AbandonedCheckoutEvidence,
  cause: 'EXPIRED' | 'CANCELLED',
): Promise<boolean> {
  const cancelled = cause === 'CANCELLED';
  const closed = await tx.payment.updateMany({
    where: {
      bookingId,
      provider: evidence.provider,
      providerOrderId: evidence.providerOrderId,
      ...(cancelled
        ? {
            // AUTHORIZED is a database status the shared type does not list.
            status: { in: [PaymentStatus.PROCESSING, 'AUTHORIZED'] as never },
            OR: [{ failureCode: null }, { failureCode: { not: CAPTURED_ON_UNPAYABLE_BOOKING } }],
          }
        : { status: PaymentStatus.PROCESSING }),
    },
    data: {
      status: PaymentStatus.FAILED,
      failureCode: cancelled ? CHECKOUT_CANCELLED : CHECKOUT_ABANDONED,
      failureMessage:
        (cancelled ? 'The buyer cancelled the booking' : 'The hold expired') +
        ` and ${evidence.provider} reported no payment on order ` +
        `${evidence.providerOrderId} (checked ${evidence.checkedAt.toISOString()}).`,
    },
  });
  if (closed.count !== 1) return false;
  await tx.auditLog.create({
    data: {
      action: cancelled ? 'PAYMENT_CHECKOUT_CANCELLED' : 'PAYMENT_CHECKOUT_ABANDONED',
      entityType: 'Booking',
      entityId: bookingId,
      metadata: {
        provider: evidence.provider,
        providerOrderId: evidence.providerOrderId,
        providerVerdict: 'NO_PAYMENT',
        checkedAt: evidence.checkedAt.toISOString(),
      },
    },
  });
  return true;
}
