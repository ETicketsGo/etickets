import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type LateCapture } from '@prisma/client';
import { BookingStatus, NotificationType, PaymentStatus } from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { NotificationService } from '../../notifications/notification.service';
import { InventoryService } from '../../inventory/inventory.service';
import { AppException, ErrorCodes } from '../../common/errors';
import { OpsAlertService } from '../../ops/alerts/ops-alert.service';
import { lateCaptureAttentionAlert } from '../../ops/alerts/ops-alert-messages';
import { PaymentProviderResolver } from '../provider/payment-provider.resolver';
import type {
  PaymentProvider,
  PaymentStatusResult,
  ProviderRefundRecord,
} from '../provider/payment-provider.interface';
import { PaymentsService } from '../payments.service';
import { resolvePaymentEnv } from '../configuration/payment-environment';
import { RECHECK_AFTER_MS } from '../../refunds/refund-reconcile';
import {
  backoffMs,
  judgeRefunds,
  lateCaptureRefundKey,
  restoreDecision,
  type RefundPicture,
} from './late-capture-policy';
import { latePaymentForBooking, recordLateCapture } from './late-capture-record';

type Mode = 'AUTO' | 'MANUAL' | 'OFF';
type Row = LateCapture;

/** States the worker still advances or watches. Terminal: RESTORED, REFUND_PROCESSED. */
const OPEN_STATES = [
  'DETECTED',
  'AWAITING_DECISION',
  'REFUND_SENDING',
  'REFUND_PENDING',
  'REFUND_FAILED',
  'MANUAL_REVIEW',
] as const;

/** How long one worker holds a row it is working on. A crashed worker's lease simply lapses. */
const LEASE_MS = 2 * 60_000;
/** How often a refund the provider accepted is re-checked until it is processed. */
const PENDING_RECHECK_MS = 30 * 60_000;
/** How often a row waiting on a person is checked for a refund made in the provider dashboard. */
const WATCH_RECHECK_MS = 60 * 60_000;
/** After this, an accepted refund that has not arrived is "delayed": customer and finance told. */
const REFUND_DELAYED_AFTER_MS = 7 * 24 * 3600_000;
/** Provider errors in a row before finance is alerted (the row keeps retrying). */
const ALERT_AFTER_FAILURES = 5;

export type CustomerStage = 'RECEIVED' | 'REFUND_INITIATED' | 'REFUND_COMPLETED' | 'REFUND_DELAYED';

/**
 * Puts right a captured payment that no booking applied.
 *
 * ── THE INCIDENT ────────────────────────────────────────────────────────────────────
 * 2026-11-25, production: a buyer paid by UPI (a new attempt on a Checkout left open) 3.5
 * minutes after their booking hold lapsed. Razorpay captured ₹712.98, the seats had gone back
 * on sale, no ticket was issued, and
 * the only record was a finance discrepancy - which an admin then resolved with a click. The
 * customer's money was still held and nothing anywhere was going to return it.
 *
 * ── WHAT THIS DOES ──────────────────────────────────────────────────────────────────
 * Every such capture gets a `LateCapture` row (`recordLateCapture`, from the confirmation
 * path), and the worker advances it on every webhook sweep tick:
 *
 *   DETECTED        verify with the provider: captured, this amount, this currency, this
 *                   booking's own order. Anything else is MANUAL_REVIEW; nothing is sent.
 *                   Refunds already at the provider (a dashboard refund) are adopted, never
 *                   repeated. Then, in AUTO mode: restore the booking if that can be guaranteed
 *                   (`restoreDecision` + an atomic re-reserve), otherwise refund. In MANUAL mode:
 *                   AWAITING_DECISION, finance alerted, the buyer told their money is safe.
 *   REFUND_SENDING  one provider refund of the full amount (fees included), keyed so a resend
 *                   cannot pay twice, and always preceded by a lookup. A lost answer is settled by
 *                   lookup, and only resent under the SAME key once RECHECK_AFTER_MS has passed.
 *   REFUND_PENDING  followed until the provider says processed (or failed). Webhooks only nudge
 *                   the row; the provider's refund list is what is believed.
 *
 * The row is the durable task: a worker restart, a provider outage or a deploy delays it and
 * never loses it. Leases stop two workers working one row at once.
 *
 * ── WHAT IT NEVER DOES ──────────────────────────────────────────────────────────────
 * It never touches a settlement, a payout or the organizer's figures: this money never
 * reached them. It never sends a refund while the provider shows one, or while it cannot ask.
 * It never confirms a booking except through the one confirmation path every payment uses.
 */
@Injectable()
export class LateCaptureService {
  private readonly logger = new Logger(LateCaptureService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: PaymentProviderResolver,
    private readonly payments: PaymentsService,
    private readonly inventory: InventoryService,
    private readonly notifications: NotificationService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    @Optional() private readonly alerts?: OpsAlertService,
  ) {}

  mode(): Mode {
    const v = this.config.get<string>('LATE_CAPTURE_MODE');
    return v === 'AUTO' || v === 'OFF' ? v : 'MANUAL';
  }

  // ─── The worker ────────────────────────────────────────────────────────────────────

  /** Advance every row that is due. Never throws: one bad row must not stall the rest. */
  async processDue(limit = 20): Promise<{ processed: number }> {
    if (this.mode() === 'OFF') return { processed: 0 };
    const now = new Date();
    const due = await this.prisma.lateCapture.findMany({
      where: {
        state: { in: [...OPEN_STATES] },
        nextAttemptAt: { lte: now },
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      },
      orderBy: { nextAttemptAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    let processed = 0;
    for (const { id } of due) {
      try {
        if (await this.advance(id)) processed += 1;
      } catch (err) {
        this.logger.error(`Late capture ${id} could not be advanced: ${messageOf(err)}`);
      }
    }
    return { processed };
  }

  /** Claim the row and take one step. False when another worker holds it. */
  async advance(id: string): Promise<boolean> {
    const now = new Date();
    const claim = await this.prisma.lateCapture.updateMany({
      where: { id, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
      data: { leaseUntil: new Date(now.getTime() + LEASE_MS) },
    });
    if (claim.count !== 1) return false;
    try {
      const row = await this.prisma.lateCapture.findUniqueOrThrow({ where: { id } });
      await this.step(row);
    } finally {
      await this.prisma.lateCapture
        .update({ where: { id }, data: { leaseUntil: null } })
        .catch(() => undefined);
    }
    return true;
  }

  private async step(row: Row): Promise<void> {
    switch (row.state) {
      case 'DETECTED':
        return this.verifyAndDecide(row);
      case 'REFUND_SENDING':
        return this.sendOrSettleRefund(row);
      case 'REFUND_PENDING':
        return this.trackRefund(row);
      case 'AWAITING_DECISION':
      case 'MANUAL_REVIEW':
      case 'REFUND_FAILED':
        return this.watchForOutsideRefund(row);
      default:
        return;
    }
  }

  // ─── DETECTED: verify, then decide ────────────────────────────────────────────────

  private async verifyAndDecide(row: Row): Promise<void> {
    const provider = this.providerFor(row);
    if (!provider?.getPayment || !provider.findPaymentRefunds) {
      return this.toManualReview(
        row,
        `The ${row.provider} adapter cannot look up payments and refunds here, so nothing is automatic. Refund it by hand in the ${row.provider} dashboard; this item will notice.`,
      );
    }

    let payment: PaymentStatusResult;
    try {
      payment = await provider.getPayment(row.providerPaymentId);
    } catch (err) {
      return this.retryLater(row, `The payment could not be looked up: ${messageOf(err)}`);
    }

    if (payment.status === 'AUTHORIZED') {
      // Razorpay captures automatically; asked again shortly.
      return this.reschedule(row, 2 * 60_000, 'Authorized at the provider; waiting for capture.');
    }
    if (payment.status !== 'CAPTURED' && payment.status !== 'REFUNDED') {
      return this.toManualReview(
        row,
        `The provider reports this payment as ${payment.rawStatus ?? payment.status}, not captured. Nothing was sent. Check it in the ${row.provider} dashboard.`,
      );
    }

    const mismatch = this.verificationMismatch(row, payment);
    if (mismatch) return this.toManualReview(row, mismatch);

    // A refund already at the provider (made by hand in the dashboard) is adopted, never repeated.
    const picture = await this.refundPicture(row, provider);
    if (!picture) return;
    if (picture.kind !== 'NONE') return this.applyPicture(row, picture);

    const booking = await this.loadBooking(row.bookingId);
    if (!booking) {
      return this.toManualReview(row, `Booking ${row.bookingId} no longer exists.`);
    }

    const restore =
      row.kind === 'DUPLICATE_CAPTURE'
        ? ({
            restorable: false,
            reason: 'the booking was already paid; this is a second charge',
          } as const)
        : restoreDecision(
            {
              bookingStatus: booking.status,
              seatBased: booking.seatBased,
              hasAddOns: booking.items.some((i) => i.addOnId),
              feePolicyId: booking.feePolicyId ?? null,
              totalMinor: booking.totalMinor,
              currency: booking.currency,
              bookingOrderId: booking.payment?.providerOrderId ?? null,
              sessionStatus: booking.eventSession?.status ?? null,
              sessionStartsAt: booking.eventSession?.startsAt ?? null,
              eventStatus: booking.event?.status ?? null,
              newerBookingsBySameBuyer: await this.newerBookingsBySameBuyer(booking),
            },
            {
              amountMinor: payment.amountMinor,
              currency: payment.currency,
              orderId: payment.orderId ?? row.providerOrderId,
            },
          );

    /*
      A person decides when automatic handling is off, and ALWAYS for a payment whose workflow a
      person started by hand (one that arrived before this existed): nobody approved an automatic
      refund of it.
    */
    if (this.mode() !== 'AUTO' || row.decidedBy === 'MANUAL_START') {
      const recommendation = restore.restorable
        ? 'Recommended: issue the tickets (the booking can be restored: stock, price and show all still allow it), or refund in full.'
        : `Recommended: refund in full, because ${restore.reason}.`;
      await this.setState(
        row,
        'AWAITING_DECISION',
        `Verified with ${row.provider}. ${recommendation}`,
        {
          nextAttemptAt: new Date(Date.now() + WATCH_RECHECK_MS),
          attempts: 0,
          lastError: null,
        },
      );
      await this.notifyCustomer(row, 'RECEIVED');
      this.alertOnce(row, 'AWAITING_DECISION', recommendation);
      return;
    }

    if (restore.restorable) {
      const restored = await this.restore(row, 'AUTO');
      if (restored === true) return;
      return this.beginRefund(row, `Could not be restored: ${restored}.`, 'AUTO');
    }
    return this.beginRefund(row, `Not restored, because ${restore.reason}.`, 'AUTO');
  }

  /** Why the provider's payment is not provably this booking's money, or null when it is. */
  private verificationMismatch(row: Row, p: PaymentStatusResult): string | null {
    if (p.amountMinor !== row.amountMinor) {
      return `The provider reports ${p.amountMinor} for this payment, not ${row.amountMinor}. Nothing was sent.`;
    }
    if (p.currency.toUpperCase() !== row.currency.toUpperCase()) {
      return `The provider reports ${p.currency} for this payment, not ${row.currency}. Nothing was sent.`;
    }
    if (row.providerOrderId && p.orderId && p.orderId !== row.providerOrderId) {
      return `The payment was made on order ${p.orderId}, not this booking's order ${row.providerOrderId}. Nothing was sent.`;
    }
    return null;
  }

  // ─── Restore ──────────────────────────────────────────────────────────────────────

  /**
   * Put the booking back and confirm it with this payment. `true` when tickets were issued;
   * otherwise why not (and nothing was changed, or the booking is left for the expiry guard).
   *
   * Two steps, because confirmation owns its own transaction:
   *   1. one transaction: claim EXPIRED -> PENDING_PAYMENT (conditional, so it runs once),
   *      re-reserve the same quantities through the oversell-proof strategy (throws, and rolls
   *      everything back, when the stock has gone), and mark the payment PROCESSING again;
   *   2. the one confirmation path, with the provider's facts, exactly as a webhook would.
   * If step 2 fails the booking is a paid, held, PENDING_PAYMENT booking with an order the
   * provider reports captured - the exact case the expiry guard already recovers.
   */
  async restore(row: Row, decidedBy: string): Promise<true | string> {
    const booking = await this.loadBooking(row.bookingId);
    if (!booking) return 'the booking no longer exists';
    const lines = booking.items
      .filter((i) => i.ticketTypeId)
      .map((i) => ({ ticketTypeId: i.ticketTypeId as string, quantity: i.quantity }));
    if (lines.length === 0) return 'the booking has no ticket lines';
    const holdExpiresAt = new Date(Date.now() + 10 * 60_000);

    try {
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.booking.updateMany({
          where: { id: booking.id, status: BookingStatus.EXPIRED },
          data: { status: BookingStatus.PENDING_PAYMENT, holdExpiresAt, cancelledAt: null },
        });
        if (claimed.count !== 1) {
          throw new AppException(
            ErrorCodes.BOOKING_NOT_PAYABLE,
            'the booking is no longer expired',
            HttpStatus.CONFLICT,
          );
        }
        await this.inventory.forSeating(false).reserve(tx, {
          eventSessionId: booking.eventSessionId,
          bookingId: booking.id,
          holdExpiresAt,
          lines,
        });
        await tx.payment.updateMany({
          where: { bookingId: booking.id },
          data: { status: PaymentStatus.PROCESSING },
        });
      });
    } catch (err) {
      if (err instanceof AppException && err.code === ErrorCodes.BOOKING_INVENTORY_UNAVAILABLE) {
        return 'the tickets are no longer available';
      }
      return messageOf(err);
    }

    try {
      const result = (await this.payments.processVerifiedEvent({
        type: 'payment.succeeded',
        bookingId: booking.id,
        providerRef: row.providerPaymentId,
        amountMinor: row.amountMinor,
        currency: row.currency,
        ...(row.providerOrderId ? { checkoutSessionId: row.providerOrderId } : {}),
      })) as { status?: string };
      if (result?.status !== 'confirmed' && result?.status !== 'already_confirmed') {
        throw new Error(`confirmation answered ${String(result?.status)}`);
      }
    } catch (err) {
      await this.toManualReview(
        row,
        `The booking was put back on hold but could not be confirmed (${messageOf(err)}). The expiry guard will retry it; check Admin console > Bookings.`,
      );
      return 'confirmation failed after the stock was re-reserved';
    }

    const fresh = await this.prisma.lateCapture.findUniqueOrThrow({ where: { id: row.id } });
    await this.setState(fresh, 'RESTORED', 'The booking was restored and its tickets issued.', {
      restoredAt: new Date(),
      decidedBy,
    });
    await this.audit.record({
      actorUserId: decidedBy === 'AUTO' ? null : decidedBy,
      organizationId: row.organizationId,
      action: 'LATE_CAPTURE_RESTORED',
      entityType: 'Booking',
      entityId: row.bookingId,
      metadata: { lateCaptureId: row.id, providerPaymentId: row.providerPaymentId },
    });
    await this.resolveDiscrepancy(row, {
      outcome: 'RESTORED',
      bookingId: row.bookingId,
      providerPaymentId: row.providerPaymentId,
      verifiedAt: new Date().toISOString(),
    });
    return true;
  }

  // ─── Refund ───────────────────────────────────────────────────────────────────────

  private async beginRefund(row: Row, reason: string, decidedBy: string): Promise<void> {
    const moved = await this.prisma.lateCapture.updateMany({
      where: { id: row.id, state: row.state },
      data: {
        state: 'REFUND_SENDING',
        stateReason: `${reason} Refunding the full amount paid.`,
        decidedBy,
        attempts: 0,
        lastError: null,
        nextAttemptAt: new Date(),
      },
    });
    if (moved.count !== 1) return;
    // Why it was refunded rather than restored, kept beside the money trail it explains.
    await this.audit.record({
      organizationId: row.organizationId,
      action: 'LATE_CAPTURE_REFUND_DECIDED',
      entityType: 'LateCapture',
      entityId: row.id,
      metadata: { reason: reason.slice(0, 300), decidedBy },
    });
    await this.syncDiscrepancy(row, 'REFUND_PENDING');
    const fresh = await this.prisma.lateCapture.findUniqueOrThrow({ where: { id: row.id } });
    return this.sendOrSettleRefund(fresh);
  }

  /**
   * Send the refund once, or settle a call whose answer was lost. Always asks first.
   *
   * The key is written BEFORE the call. Razorpay treats `receipt` as an idempotency key and
   * refuses a second create under it, so even a resend under the same key cannot pay twice;
   * the lookup is the first guard and the key the second.
   */
  private async sendOrSettleRefund(row: Row): Promise<void> {
    const provider = this.providerFor(row);
    if (!provider?.findPaymentRefunds) {
      return this.toManualReview(row, `The ${row.provider} adapter cannot list refunds here.`);
    }
    const picture = await this.refundPicture(row, provider);
    if (!picture) return;
    if (picture.kind !== 'NONE') return this.applyPicture(row, picture);
    if (picture.ownFailed && row.refundCallStartedAt) {
      return this.markRefundFailed(row, picture.ownFailed.refundRef);
    }

    if (row.refundCallStartedAt) {
      const believeAt = row.refundCallStartedAt.getTime() + RECHECK_AFTER_MS;
      if (Date.now() < believeAt) {
        // A call whose answer was lost may still be in flight; the empty list proves nothing yet.
        return this.reschedule(
          row,
          believeAt - Date.now(),
          'The refund call was not answered and the provider does not list it yet. Asking again before sending anything.',
        );
      }
    }

    const generation = Math.max(1, row.refundGeneration);
    const key = row.refundKey ?? lateCaptureRefundKey(row.id, generation);
    const started = await this.prisma.lateCapture.updateMany({
      where: { id: row.id, state: 'REFUND_SENDING', refundKey: row.refundKey },
      data: { refundKey: key, refundGeneration: generation, refundCallStartedAt: new Date() },
    });
    if (started.count !== 1) return;

    let result;
    try {
      result = await provider.refund({
        providerRef: row.providerPaymentId,
        amountMinor: row.amountMinor,
        currency: row.currency,
        reason: 'Payment arrived after the booking had ended; full refund',
        idempotencyKey: key,
      });
    } catch (err) {
      await this.audit.record({
        organizationId: row.organizationId,
        action: 'LATE_CAPTURE_REFUND_UNANSWERED',
        entityType: 'LateCapture',
        entityId: row.id,
        metadata: { refundKey: key, error: messageOf(err) },
      });
      // Settled by lookup on the next tick, never by resending now.
      return this.reschedule(
        row,
        60_000,
        'The refund call was not answered. Checking with the provider before anything else is sent.',
        messageOf(err),
      );
    }

    await this.audit.record({
      organizationId: row.organizationId,
      action: 'LATE_CAPTURE_REFUND_SENT',
      entityType: 'LateCapture',
      entityId: row.id,
      metadata: {
        refundKey: key,
        providerRefundId: result.providerRef,
        status: result.status,
        amountMinor: row.amountMinor,
        currency: row.currency,
      },
    });
    const fresh = await this.prisma.lateCapture.findUniqueOrThrow({ where: { id: row.id } });
    if (result.status === 'FAILED') return this.markRefundFailed(fresh, result.providerRef);
    return this.applyPicture(fresh, {
      kind: 'COVERED',
      processed: result.status === 'COMPLETED',
      refundRef: result.providerRef,
      refundedMinor: row.amountMinor,
    });
  }

  /** REFUND_PENDING: believe the provider's refund list, never the webhook payload. */
  private async trackRefund(row: Row): Promise<void> {
    const provider = this.providerFor(row);
    if (!provider?.findPaymentRefunds) return;
    const picture = await this.refundPicture(row, provider);
    if (!picture) return;
    if (picture.kind === 'NONE') {
      if (picture.ownFailed || row.providerRefundId) {
        return this.markRefundFailed(row, picture.ownFailed?.refundRef ?? row.providerRefundId);
      }
      return this.reschedule(row, PENDING_RECHECK_MS, row.stateReason ?? 'Refund accepted.');
    }
    return this.applyPicture(row, picture);
  }

  /** Waiting on a person: still notice a refund made by hand in the provider dashboard. */
  private async watchForOutsideRefund(row: Row): Promise<void> {
    const provider = this.providerFor(row);
    if (!provider?.findPaymentRefunds) {
      return this.reschedule(row, WATCH_RECHECK_MS, row.stateReason ?? '');
    }
    let refunds: ProviderRefundRecord[];
    try {
      refunds = await provider.findPaymentRefunds(row.providerPaymentId);
    } catch {
      return this.reschedule(row, WATCH_RECHECK_MS, row.stateReason ?? '');
    }
    const picture = judgeRefunds(refunds, row.amountMinor, row.refundKey);
    if (picture.kind === 'COVERED') return this.applyPicture(row, picture);
    return this.reschedule(row, WATCH_RECHECK_MS, row.stateReason ?? '');
  }

  /** The provider's refunds for this payment, judged. Null (and rescheduled) when it cannot say. */
  private async refundPicture(row: Row, provider: PaymentProvider): Promise<RefundPicture | null> {
    try {
      const refunds = await provider.findPaymentRefunds!(row.providerPaymentId);
      return judgeRefunds(refunds, row.amountMinor, row.refundKey);
    } catch (err) {
      await this.retryLater(
        row,
        `The provider could not be asked about refunds, so nothing was sent: ${messageOf(err)}`,
      );
      return null;
    }
  }

  /** Move to whatever the provider's refunds say. */
  private async applyPicture(row: Row, picture: RefundPicture): Promise<void> {
    if (picture.kind === 'NONE') return;
    if (picture.kind === 'MISMATCH') return this.toManualReview(row, picture.reason);

    const now = new Date();
    if (picture.processed) {
      await this.setState(
        row,
        'REFUND_PROCESSED',
        'Refunded in full. The provider reports it processed.',
        {
          providerRefundId: picture.refundRef,
          providerRefundStatus: 'processed',
          refundedMinor: picture.refundedMinor,
          refundInitiatedAt: row.refundInitiatedAt ?? now,
          refundProcessedAt: now,
          lastError: null,
        },
      );
      await this.notifyCustomer(row, 'REFUND_INITIATED', picture.refundRef);
      await this.notifyCustomer(row, 'REFUND_COMPLETED', picture.refundRef);
      await this.resolveDiscrepancy(row, {
        outcome: 'REFUNDED',
        providerPaymentId: row.providerPaymentId,
        providerRefundId: picture.refundRef,
        refundStatus: 'processed',
        refundedMinor: picture.refundedMinor,
        currency: row.currency,
        verifiedAt: now.toISOString(),
      });
      await this.audit.record({
        organizationId: row.organizationId,
        action: 'LATE_CAPTURE_REFUND_PROCESSED',
        entityType: 'LateCapture',
        entityId: row.id,
        metadata: { providerRefundId: picture.refundRef, amountMinor: picture.refundedMinor },
      });
      return;
    }

    const initiatedAt = row.refundInitiatedAt ?? now;
    await this.setState(
      row,
      'REFUND_PENDING',
      'Refund accepted by the provider; waiting for it to reach the customer.',
      {
        providerRefundId: picture.refundRef,
        providerRefundStatus: 'pending',
        refundedMinor: picture.refundedMinor,
        refundInitiatedAt: initiatedAt,
        nextAttemptAt: new Date(now.getTime() + PENDING_RECHECK_MS),
        attempts: 0,
        lastError: null,
      },
    );
    await this.syncDiscrepancy(row, 'REFUND_PENDING');
    await this.notifyCustomer(row, 'REFUND_INITIATED', picture.refundRef);
    if (now.getTime() - initiatedAt.getTime() > REFUND_DELAYED_AFTER_MS) {
      await this.notifyCustomer(row, 'REFUND_DELAYED', picture.refundRef);
      this.alertOnce(row, 'REFUND_DELAYED', 'The refund has not been processed after 7 days.');
    }
  }

  private async markRefundFailed(row: Row, refundRef: string | null): Promise<void> {
    await this.setState(
      row,
      'REFUND_FAILED',
      'The provider could not pay the refund. Retry it from here, or pay the customer by hand.',
      {
        providerRefundId: refundRef,
        providerRefundStatus: 'failed',
        nextAttemptAt: new Date(Date.now() + WATCH_RECHECK_MS),
      },
    );
    await this.syncDiscrepancy(row, 'INVESTIGATING');
    await this.notifyCustomer(row, 'REFUND_DELAYED', refundRef ?? undefined);
    await this.audit.record({
      organizationId: row.organizationId,
      action: 'LATE_CAPTURE_REFUND_FAILED',
      entityType: 'LateCapture',
      entityId: row.id,
      metadata: { providerRefundId: refundRef },
    });
    this.alertOnce(row, 'REFUND_FAILED', 'The provider reported the refund failed.', true);
  }

  // ─── Admin actions ────────────────────────────────────────────────────────────────

  /** Everything the console shows for one discrepancy's payment. */
  async forDiscrepancy(discrepancyId: string) {
    return this.prisma.lateCapture.findFirst({ where: { discrepancyId } });
  }

  async list(): Promise<Row[]> {
    return this.prisma.lateCapture.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
  }

  /**
   * Start the workflow for a discrepancy filed before it existed (the 2026-11-25 payment). It is
   * recorded and VERIFIED only; nothing is sent until a person decides, whatever the mode.
   */
  async startForDiscrepancy(discrepancyId: string, actorUserId: string): Promise<Row> {
    const d = await this.prisma.reconciliationDiscrepancy.findUnique({
      where: { id: discrepancyId },
    });
    if (!d) throw notFound('Discrepancy not found.');
    if (d.type !== 'PAYMENT_MISSING_INTERNALLY' && d.type !== 'DUPLICATE_CAPTURE') {
      throw conflict('Only a captured payment that no booking applied can be recovered here.');
    }
    const attempt = await this.prisma.paymentAttempt.findFirst({
      where: { providerRef: d.entityRef, status: 'SUCCEEDED' },
      orderBy: { createdAt: 'asc' },
      select: {
        payment: {
          select: {
            provider: true,
            providerOrderId: true,
            bookingId: true,
            booking: { select: { organizationId: true, currency: true } },
          },
        },
      },
    });
    if (!attempt?.payment?.booking) {
      throw conflict(`No booking payment records provider payment ${d.entityRef}.`);
    }
    const p = attempt.payment;
    const { id, created } = await recordLateCapture(this.prisma, {
      env: resolvePaymentEnv(this.config.get<string>('APP_ENV')),
      kind: d.type === 'DUPLICATE_CAPTURE' ? 'DUPLICATE_CAPTURE' : 'UNPAYABLE_BOOKING',
      provider: p.provider,
      providerPaymentId: d.entityRef,
      providerOrderId: p.providerOrderId,
      bookingId: p.bookingId,
      organizationId: p.booking!.organizationId,
      amountMinor: d.amountMinor ?? 0,
      currency: d.currency ?? p.booking!.currency,
      discrepancyId: d.id,
    });
    if (created) {
      // Verified and parked for a person, regardless of mode: it predates this workflow.
      await this.prisma.lateCapture.update({
        where: { id },
        data: { state: 'DETECTED', decidedBy: 'MANUAL_START' },
      });
    }
    await this.audit.record({
      actorUserId,
      action: 'LATE_CAPTURE_STARTED',
      entityType: 'ReconciliationDiscrepancy',
      entityId: d.id,
      metadata: { lateCaptureId: id, providerPaymentId: d.entityRef, created },
    });
    await this.reopenIfResolvedWithoutEvidence(d.id, actorUserId);
    return this.prisma.lateCapture.findUniqueOrThrow({ where: { id } });
  }

  /** A person decides: refund in full, or restore (issue the tickets) when that is still safe. */
  async decide(
    id: string,
    decision: 'REFUND' | 'RESTORE',
    actorUserId: string,
    reason: string,
  ): Promise<Row> {
    const row = await this.prisma.lateCapture.findUnique({ where: { id } });
    if (!row) throw notFound('Late payment not found.');
    if (!['AWAITING_DECISION', 'MANUAL_REVIEW', 'REFUND_FAILED'].includes(row.state)) {
      throw conflict(
        `This payment is ${row.state.toLowerCase().replace(/_/g, ' ')}; there is nothing to decide.`,
      );
    }
    await this.audit.record({
      actorUserId,
      organizationId: row.organizationId,
      action:
        decision === 'REFUND' ? 'LATE_CAPTURE_REFUND_APPROVED' : 'LATE_CAPTURE_RESTORE_APPROVED',
      entityType: 'LateCapture',
      entityId: row.id,
      metadata: { reason, fromState: row.state, providerPaymentId: row.providerPaymentId },
    });

    if (decision === 'RESTORE') {
      if (row.kind === 'DUPLICATE_CAPTURE')
        throw conflict('A second charge cannot be restored; refund it.');
      const provider = this.providerFor(row);
      if (!provider?.getPayment) throw conflict('The provider cannot be asked about this payment.');
      const payment = await provider.getPayment(row.providerPaymentId);
      const mismatch = this.verificationMismatch(row, payment);
      if (mismatch || payment.status !== 'CAPTURED') {
        throw conflict(
          mismatch ??
            `The provider reports this payment as ${payment.rawStatus ?? payment.status}.`,
        );
      }
      const booking = await this.loadBooking(row.bookingId);
      if (!booking) throw notFound('Booking not found.');
      const decisionNow = restoreDecision(
        {
          bookingStatus: booking.status,
          seatBased: booking.seatBased,
          hasAddOns: booking.items.some((i) => i.addOnId),
          feePolicyId: booking.feePolicyId ?? null,
          totalMinor: booking.totalMinor,
          currency: booking.currency,
          bookingOrderId: booking.payment?.providerOrderId ?? null,
          sessionStatus: booking.eventSession?.status ?? null,
          sessionStartsAt: booking.eventSession?.startsAt ?? null,
          eventStatus: booking.event?.status ?? null,
          newerBookingsBySameBuyer: await this.newerBookingsBySameBuyer(booking),
        },
        {
          amountMinor: payment.amountMinor,
          currency: payment.currency,
          orderId: payment.orderId ?? row.providerOrderId,
        },
      );
      if (!decisionNow.restorable) throw conflict(`It cannot be restored: ${decisionNow.reason}.`);
      const outcome = await this.restore(row, actorUserId);
      if (outcome !== true) throw conflict(`It could not be restored: ${outcome}.`);
      return this.prisma.lateCapture.findUniqueOrThrow({ where: { id } });
    }

    /*
      REFUND. After a refused refund the provider gave a definite answer to the old key, so a
      new generation is used; otherwise the same key carries on.
    */
    const newGeneration = row.state === 'REFUND_FAILED';
    const moved = await this.prisma.lateCapture.updateMany({
      where: { id, state: row.state },
      data: {
        state: 'REFUND_SENDING',
        stateReason: `Refund approved by an administrator: ${reason}`,
        decidedBy: actorUserId,
        attempts: 0,
        lastError: null,
        nextAttemptAt: new Date(),
        ...(newGeneration
          ? {
              refundKey: null,
              refundCallStartedAt: null,
              providerRefundId: null,
              providerRefundStatus: null,
              refundGeneration: row.refundGeneration + 1,
            }
          : {}),
      },
    });
    if (moved.count !== 1)
      throw conflict('Somebody else changed this payment just now. Reload it.');
    await this.syncDiscrepancy(row, 'REFUND_PENDING');
    await this.advance(id);
    return this.prisma.lateCapture.findUniqueOrThrow({ where: { id } });
  }

  /** Ask the provider again now (e.g. after refunding by hand in its dashboard). */
  async recheck(id: string, actorUserId: string): Promise<Row> {
    const row = await this.prisma.lateCapture.findUnique({ where: { id } });
    if (!row) throw notFound('Late payment not found.');
    await this.prisma.lateCapture.update({ where: { id }, data: { nextAttemptAt: new Date() } });
    await this.audit.record({
      actorUserId,
      organizationId: row.organizationId,
      action: 'LATE_CAPTURE_RECHECKED',
      entityType: 'LateCapture',
      entityId: id,
    });
    await this.advance(id);
    return this.prisma.lateCapture.findUniqueOrThrow({ where: { id } });
  }

  /**
   * A refund webhook for a payment we track. Nudges the row to be re-read from the provider
   * at once; the payload itself is not trusted to move money state. True when it was ours.
   */
  async onProviderRefundEvent(provider: string, providerPaymentId: string): Promise<boolean> {
    const moved = await this.prisma.lateCapture.updateMany({
      where: { provider, providerPaymentId },
      data: { nextAttemptAt: new Date() },
    });
    return moved.count > 0;
  }

  /** What the buyer of a booking may see about money that arrived after it ended. */
  customerView(bookingId: string) {
    return latePaymentForBooking(this.prisma, bookingId);
  }

  // ─── Plumbing ─────────────────────────────────────────────────────────────────────

  private providerFor(row: Row): PaymentProvider | null {
    try {
      return this.resolver.get(row.provider);
    } catch {
      return null;
    }
  }

  private loadBooking(id: string) {
    return this.prisma.booking.findUnique({
      where: { id },
      include: {
        items: true,
        payment: { select: { providerOrderId: true } },
        event: { select: { status: true, title: true } },
        eventSession: { select: { status: true, startsAt: true } },
      },
    });
  }

  private async newerBookingsBySameBuyer(b: {
    id: string;
    eventSessionId: string;
    createdAt: Date;
    buyerEmail: string;
    userId: string | null;
  }): Promise<number> {
    return this.prisma.booking.count({
      where: {
        id: { not: b.id },
        eventSessionId: b.eventSessionId,
        createdAt: { gt: b.createdAt },
        status: { in: [BookingStatus.CONFIRMED, BookingStatus.PENDING_PAYMENT] },
        OR: [
          { buyerEmail: { equals: b.buyerEmail, mode: 'insensitive' } },
          ...(b.userId ? [{ userId: b.userId }] : []),
        ],
      },
    });
  }

  private async setState(
    row: Row,
    state: Row['state'],
    reason: string,
    data: Prisma.LateCaptureUpdateInput = {},
  ): Promise<void> {
    await this.prisma.lateCapture.update({
      where: { id: row.id },
      data: { state, stateReason: reason, ...data },
    });
    Object.assign(row, { state, stateReason: reason });
  }

  private async toManualReview(row: Row, reason: string): Promise<void> {
    await this.setState(row, 'MANUAL_REVIEW', reason, {
      nextAttemptAt: new Date(Date.now() + WATCH_RECHECK_MS),
    });
    await this.syncDiscrepancy(row, 'INVESTIGATING');
    await this.notifyCustomer(row, 'RECEIVED');
    await this.audit.record({
      organizationId: row.organizationId,
      action: 'LATE_CAPTURE_MANUAL_REVIEW',
      entityType: 'LateCapture',
      entityId: row.id,
      metadata: { reason: reason.slice(0, 300) },
    });
    this.alertOnce(row, 'MANUAL_REVIEW', reason, true);
  }

  private async reschedule(row: Row, inMs: number, reason: string, lastError?: string) {
    await this.prisma.lateCapture.update({
      where: { id: row.id },
      data: {
        nextAttemptAt: new Date(Date.now() + inMs),
        stateReason: reason || row.stateReason,
        ...(lastError !== undefined ? { lastError: lastError.slice(0, 500) } : {}),
      },
    });
  }

  private async retryLater(row: Row, error: string): Promise<void> {
    const attempts = row.attempts + 1;
    await this.prisma.lateCapture.update({
      where: { id: row.id },
      data: {
        attempts,
        lastError: error.slice(0, 500),
        nextAttemptAt: new Date(Date.now() + backoffMs(attempts)),
      },
    });
    if (attempts === ALERT_AFTER_FAILURES) this.alertOnce(row, 'PROVIDER_UNREACHABLE', error, true);
  }

  /**
   * Keep the finance item's workflow in step. Never touches an item a person already resolved
   * WITH evidence; an item resolved without it is not financially resolved and is updated.
   */
  private async syncDiscrepancy(row: Row, workflowState: string): Promise<void> {
    if (!row.discrepancyId) return;
    await this.prisma.reconciliationDiscrepancy.updateMany({
      where: { id: row.discrepancyId, evidence: { equals: Prisma.DbNull } },
      data: { workflowState },
    });
  }

  private async resolveDiscrepancy(row: Row, evidence: Record<string, unknown>): Promise<void> {
    if (!row.discrepancyId) return;
    await this.prisma.reconciliationDiscrepancy.update({
      where: { id: row.discrepancyId },
      data: {
        status: 'RESOLVED',
        workflowState: 'FINANCIALLY_RESOLVED',
        evidence: evidence as Prisma.InputJsonValue,
        resolvedAt: new Date(),
        resolutionNotes:
          evidence.outcome === 'RESTORED'
            ? `Restored automatically: booking ${row.bookingId} confirmed with ${row.providerPaymentId}.`
            : `Refunded in full: ${String(evidence.providerRefundId)} processed at ${row.provider}.`,
      },
    });
    await this.audit.record({
      action: 'PAYMENT_DISCREPANCY_RESOLVED',
      entityType: 'ReconciliationDiscrepancy',
      entityId: row.discrepancyId,
      metadata: { lateCaptureId: row.id, evidence, by: 'LATE_CAPTURE_WORKFLOW' },
    });
  }

  /** An item a person resolved WITHOUT provider evidence goes back to open while work remains. */
  private async reopenIfResolvedWithoutEvidence(discrepancyId: string, actorUserId: string) {
    const reopened = await this.prisma.reconciliationDiscrepancy.updateMany({
      where: {
        id: discrepancyId,
        status: { in: ['RESOLVED', 'IGNORED'] },
        evidence: { equals: Prisma.DbNull },
      },
      data: { status: 'OPEN', workflowState: 'RECOVERY_PENDING', resolvedAt: null },
    });
    if (reopened.count === 1) {
      await this.audit.record({
        actorUserId,
        action: 'PAYMENT_DISCREPANCY_REOPENED',
        entityType: 'ReconciliationDiscrepancy',
        entityId: discrepancyId,
        metadata: { reason: 'resolved without provider evidence; recovery started' },
      });
    }
  }

  /**
   * Tell the buyer, once per stage. Email and in-app (the LATE_PAYMENT_UPDATE policy); no SMS,
   * because Indian SMS needs a DLT-registered template this platform does not have yet.
   */
  private async notifyCustomer(row: Row, stage: CustomerStage, refundId?: string): Promise<void> {
    if (row.kind !== 'UNPAYABLE_BOOKING' && stage === 'RECEIVED') return;
    const fresh = await this.prisma.lateCapture.findUnique({
      where: { id: row.id },
      select: { notifiedStages: true },
    });
    if (fresh?.notifiedStages.includes(stage)) return;
    const booking = await this.prisma.booking.findUnique({
      where: { id: row.bookingId },
      select: {
        userId: true,
        buyerEmail: true,
        event: { select: { title: true } },
        eventSession: { select: { startsAt: true } },
      },
    });
    if (!booking) return;
    try {
      await this.notifications.send({
        type: NotificationType.LATE_PAYMENT_UPDATE,
        userId: booking.userId,
        toEmail: booking.buyerEmail,
        intentKey: `late-payment:${row.id}:${stage}`,
        payload: {
          stage,
          kind: row.kind,
          eventTitle: booking.event?.title ?? 'your event',
          startsAt: booking.eventSession?.startsAt?.toISOString() ?? '',
          amountMinor: row.amountMinor,
          currency: row.currency,
          ...(refundId ? { refundId } : {}),
        },
      });
      await this.prisma.lateCapture.update({
        where: { id: row.id },
        data: { notifiedStages: { push: stage } },
      });
    } catch (err) {
      this.logger.error(`Late payment notice ${stage} for ${row.id} failed: ${messageOf(err)}`);
    }
  }

  private alertOnce(row: Row, state: string, reason: string, always = false): void {
    if (!always && row.alertedAt) return;
    void this.prisma.lateCapture
      .update({ where: { id: row.id }, data: { alertedAt: new Date() } })
      .catch(() => undefined);
    void this.alerts?.notify(
      lateCaptureAttentionAlert({
        lateCaptureId: row.id,
        bookingId: row.bookingId,
        provider: row.provider,
        providerPaymentId: row.providerPaymentId,
        amountMinor: row.amountMinor,
        currency: row.currency,
        state,
        reason,
      }),
    );
  }
}

function messageOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

function notFound(message: string) {
  return new AppException(ErrorCodes.NOT_FOUND, message, HttpStatus.NOT_FOUND);
}

function conflict(message: string) {
  return new AppException(ErrorCodes.CONFLICT, message, HttpStatus.CONFLICT);
}
