import type { Prisma } from '@prisma/client';
import { PaymentStatus } from '@eticketsgo/shared-types';

/** The `failureCode` of a payment whose late capture was refunded in full. */
export const LATE_CAPTURE_REFUNDED = 'LATE_CAPTURE_REFUNDED';

/** The late capture as this needs it. */
export interface LateRefundSubject {
  kind: string;
  provider: string;
  providerPaymentId: string;
  providerOrderId: string | null;
  bookingId: string;
  amountMinor: number;
  currency: string;
}

/** The provider's processed refund. */
export interface ProcessedLateRefund {
  refundedMinor: number;
  providerRefundId: string;
  processedAt: Date;
}

/**
 * Close the booking's payment once a late capture on it has been refunded in full.
 *
 * -- THE GAP ---------------------------------------------------------------------------
 * A capture that arrives after its booking can no longer be paid is put right by the
 * late-capture workflow, which refunds it and records everything on its `LateCapture` row.
 * The Payment row was never told: on production one such payment still read PROCESSING, with
 * no `paidAt` and nothing refunded, weeks after the money had gone back (2026-10-06,
 * Rs 519.18). Anything reading Payment alone saw an open payment that did not exist.
 *
 * -- WHY FAILED, AND NOT REFUNDED ------------------------------------------------------
 * REFUNDED means "applied to the booking, then refunded through a Refund row". Settlement and
 * payout code count every SUCCEEDED / PARTIALLY_REFUNDED / REFUNDED payment's organizer share
 * as the organizer's sales and subtract refunds from Refund rows only
 * (`settlement.service.ts` CAPTURED_PAYMENT_STATUSES). A late capture never reached the
 * organizer and has no Refund row, so REFUNDED here would pay the organizer money that went
 * back to the buyer. The payment was never applied: it is closed as FAILED, with
 * `providerStatus = refunded`, the code `LATE_CAPTURE_REFUNDED` and the provider's ids in the
 * message. `refundedMinor` stays 0 for the same reason: it counts Refund rows, and the money
 * movement itself lives on the LateCapture row, its single record.
 *
 * -- WHAT IT NEVER TOUCHES -------------------------------------------------------------
 * A DUPLICATE_CAPTURE: that booking WAS paid, by another capture, and its payment is the
 * applied one. A payment already applied (SUCCEEDED and the refunded states), or on another
 * provider or order. Conditional on all of that, so it is safe to run twice and safe against
 * a concurrent confirmation.
 *
 * Returns whether the payment row was changed.
 */
export async function closePaymentAfterLateRefund(
  tx: Prisma.TransactionClient,
  row: LateRefundSubject,
  refund: ProcessedLateRefund,
): Promise<boolean> {
  if (row.kind !== 'UNPAYABLE_BOOKING') return false;
  if (refund.refundedMinor < row.amountMinor) return false;
  const res = await tx.payment.updateMany({
    where: {
      bookingId: row.bookingId,
      provider: row.provider,
      status: {
        in: [PaymentStatus.REQUIRES_PAYMENT, PaymentStatus.PROCESSING, PaymentStatus.FAILED],
      },
      ...(row.providerOrderId ? { providerOrderId: row.providerOrderId } : {}),
    },
    data: {
      status: PaymentStatus.FAILED,
      providerStatus: 'refunded',
      failureCode: LATE_CAPTURE_REFUNDED,
      failureMessage: lateRefundMessage(row, refund).slice(0, 500),
    },
  });
  return res.count === 1;
}

/** What happened, in words a person reading the payment can act on. */
export function lateRefundMessage(row: LateRefundSubject, refund: ProcessedLateRefund): string {
  return (
    `Captured ${row.amountMinor} ${row.currency} as ${row.providerPaymentId} after the booking ` +
    `could no longer be paid; no ticket was issued. Refunded in full ` +
    `(${refund.refundedMinor} ${row.currency}, ${refund.providerRefundId}), processed ` +
    `${refund.processedAt.toISOString()}. The late-capture record holds the details.`
  );
}
