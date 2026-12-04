import { Injectable, Logger } from '@nestjs/common';
import { BookingStatus, PaymentStatus } from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { PaymentsService } from '../payments.service';
import { closeCheckoutWithNoPayment } from '../../inventory/expire-pending-booking';
import { PendingPaymentRecoveryService } from './pending-payment-recovery.service';
import {
  CANCELLED_CHECKOUT_WINDOW_DAYS,
  CHECKOUT_AWAITING_RECONCILIATION,
  cancelledCheckoutRetryState,
} from './cancelled-checkout-resolver';

/** What one run did. */
export interface CancelledCheckoutRunSummary {
  /** Open payments on cancelled bookings inside the window. */
  candidates: number;
  /** Asked the provider this run. */
  asked: number;
  /** Closed as FAILED / CHECKOUT_CANCELLED on the provider's word that nobody paid. */
  closed: number;
  /** Captures handed to the late-capture workflow (refunded there, once). */
  handedToLateCapture: number;
  /** Still no definite answer; asked again on a later run. */
  stillPending: number;
  /** Retries used up; left for a person through the daily report. */
  exhausted: number;
}

const EMPTY: CancelledCheckoutRunSummary = {
  candidates: 0,
  asked: 0,
  closed: 0,
  handedToLateCapture: 0,
  stillPending: 0,
  exhausted: 0,
};

/** The `failureCode` the confirm path writes when a capture lands on an unpayable booking. */
const CAPTURED_ON_UNPAYABLE_BOOKING = 'CAPTURED_ON_UNPAYABLE_BOOKING';

/**
 * Settles payments left open when a buyer cancelled during checkout.
 *
 * -- WHY ------------------------------------------------------------------------------
 * A cancel asks the provider first (`PendingPaymentRecoveryService.checkBeforeCancel`). When
 * the provider could not give a definite answer - a UPI request still awaiting the buyer, a
 * timeout, an error - the booking is cancelled but its payment is left PROCESSING or
 * AUTHORIZED, because a cancel is not a payment failure. This finishes the job, with bounded
 * retries (`cancelled-checkout-resolver.ts`):
 *
 *   - none: closed as FAILED / CHECKOUT_CANCELLED, by the same guarded update the cancel uses;
 *   - captured: put through the canonical confirmation path, which finds the booking cancelled
 *     and records a late capture (`recordUnappliedCapture`); the late-capture workflow then
 *     refunds it once, under its own key. Nothing is refunded here;
 *   - in_progress / unverifiable: left as it is, and asked again after a growing delay.
 *
 * -- WHAT KEEPS IT SAFE ---------------------------------------------------------------
 * Every write is conditional. The close matches only the exact provider order, still open, and
 * never one already marked captured. A capture is handed over only when no late-capture row
 * exists for it, and that row is unique on (provider, provider payment id), so two runs, a
 * webhook and this can never produce two refunds. A booking with any late-capture row is left
 * to that workflow entirely. Never throws: one bad row cannot stall the sweep it rides on.
 */
@Injectable()
export class CancelledCheckoutResolverService {
  private readonly logger = new Logger(CancelledCheckoutResolverService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly recovery: PendingPaymentRecoveryService,
    private readonly payments: PaymentsService,
  ) {}

  /** Never throws: a failure is logged and reported as an empty run. */
  async run(now = new Date(), limit = 25): Promise<CancelledCheckoutRunSummary> {
    try {
      return await this.runUnsafe(now, limit);
    } catch (err) {
      this.logger.error(
        `Cancelled checkout reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { ...EMPTY };
    }
  }

  private async runUnsafe(now: Date, limit: number): Promise<CancelledCheckoutRunSummary> {
    const since = new Date(now.getTime() - CANCELLED_CHECKOUT_WINDOW_DAYS * 24 * 3600_000);
    const candidates = await this.prisma.payment.findMany({
      where: {
        // AUTHORIZED is a database status the shared type does not list.
        status: { in: [PaymentStatus.PROCESSING, 'AUTHORIZED'] as never },
        providerOrderId: { not: null },
        OR: [{ failureCode: null }, { failureCode: { not: CAPTURED_ON_UNPAYABLE_BOOKING } }],
        booking: { status: BookingStatus.CANCELLED, cancelledAt: { gte: since } },
      },
      select: {
        id: true,
        bookingId: true,
        provider: true,
        providerOrderId: true,
        booking: { select: { organizationId: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });

    const summary: CancelledCheckoutRunSummary = { ...EMPTY, candidates: candidates.length };
    for (const p of candidates) {
      if (summary.asked >= limit) break;
      try {
        await this.resolveOne(p, now, summary);
      } catch (err) {
        this.logger.error(
          `Cancelled checkout ${p.bookingId} could not be reconciled; retried later: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (summary.closed + summary.handedToLateCapture > 0 || summary.exhausted > 0) {
      this.logger.log(`Cancelled checkout reconciliation: ${JSON.stringify(summary)}`);
    }
    return summary;
  }

  private async resolveOne(
    p: {
      bookingId: string;
      provider: string;
      providerOrderId: string | null;
      booking: { organizationId: string } | null;
    },
    now: Date,
    summary: CancelledCheckoutRunSummary,
  ): Promise<void> {
    // The late-capture workflow already owns this booking's money: never a second path.
    const owned = await this.prisma.lateCapture.findFirst({
      where: { bookingId: p.bookingId },
      select: { id: true },
    });
    if (owned) return;

    const attempts = await this.prisma.auditLog.findMany({
      where: {
        entityType: 'Booking',
        entityId: p.bookingId,
        action: CHECKOUT_AWAITING_RECONCILIATION,
      },
      select: { createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    const state = cancelledCheckoutRetryState(attempts.length, attempts[0]?.createdAt ?? null, now);
    if (state === 'exhausted') {
      summary.exhausted += 1;
      return;
    }
    if (state === 'wait') return;

    const orderId = p.providerOrderId as string;
    summary.asked += 1;
    const checkedAt = new Date();
    const verdict = await this.recovery.askProvider(p.provider, orderId);

    if (verdict.kind === 'none') {
      const closed = await this.prisma.$transaction((tx) =>
        closeCheckoutWithNoPayment(
          tx,
          p.bookingId,
          { provider: p.provider, providerOrderId: orderId, checkedAt },
          'CANCELLED',
        ),
      );
      if (closed) summary.closed += 1;
      return;
    }

    if (verdict.kind === 'captured') {
      // Unique on (provider, provider payment id): already recorded means already in hand.
      const recorded = await this.prisma.lateCapture.findUnique({
        where: {
          provider_providerPaymentId: {
            provider: p.provider,
            providerPaymentId: verdict.providerRef,
          },
        },
        select: { id: true },
      });
      if (recorded) return;
      this.logger.error(
        `Cancelled booking ${p.bookingId}: ${p.provider} reports order ${orderId} PAID as ` +
          `${verdict.providerRef} (${verdict.amountMinor} ${verdict.currency}). Handing it to ` +
          'the late-capture workflow through the confirmation path.',
      );
      try {
        await this.payments.processVerifiedEvent({
          type: 'payment.succeeded',
          bookingId: p.bookingId,
          providerRef: verdict.providerRef,
          amountMinor: verdict.amountMinor,
          currency: verdict.currency,
          checkoutSessionId: orderId,
        });
        summary.handedToLateCapture += 1;
      } catch (err) {
        await this.recordAttempt(p, attempts.length + 1, 'captured', (err as Error)?.message);
        summary.stillPending += 1;
      }
      return;
    }

    await this.recordAttempt(p, attempts.length + 1, verdict.kind, verdict.reason);
    summary.stillPending += 1;
  }

  /** One unanswered question: the audit entry is both the record and the retry counter. */
  private async recordAttempt(
    p: {
      bookingId: string;
      provider: string;
      providerOrderId: string | null;
      booking: { organizationId: string } | null;
    },
    attempt: number,
    verdict: string,
    reason: string | undefined,
  ): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        organizationId: p.booking?.organizationId ?? null,
        action: CHECKOUT_AWAITING_RECONCILIATION,
        entityType: 'Booking',
        entityId: p.bookingId,
        metadata: {
          source: 'resolver',
          attempt,
          provider: p.provider,
          providerOrderId: p.providerOrderId,
          verdict,
          reason: (reason ?? 'unknown').slice(0, 300),
        },
      },
    });
  }
}
