import { HttpStatus, Injectable } from '@nestjs/common';
import { WebhookProcessingStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../../audit/audit.service';
import { AppException, ErrorCodes } from '../../../common/errors';
import type { RequestUser } from '../../../common/decorators';
import { StripeTreasuryClient } from '../../treasury/stripe-treasury.client';
import { StripeWebhookProcessor } from './stripe-webhook.processor';

const UNRESOLVED: WebhookProcessingStatus[] = [
  WebhookProcessingStatus.FAILED,
  WebhookProcessingStatus.DEAD_LETTER,
  WebhookProcessingStatus.RECEIVED,
];

/**
 * A PROCESSING row untouched this long is taken as abandoned (a handler that died). Well past
 * any real run (Stripe calls time out in seconds), so a slow original run cannot overlap.
 */
const PROCESSING_ABANDONED_MS = 60 * 60 * 1000;

/** Our Payment states in which the buyer's money was captured. */
const CAPTURED = new Set(['SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED']);
/** Our Payment states in which no money was taken. */
const NOT_CAPTURED = new Set(['REQUIRES_PAYMENT', 'FAILED', 'VOIDED']);
/** Stripe dispute statuses that are final, and the status our Dispute row then holds. */
const DISPUTE_FINAL: Record<string, string> = {
  won: 'WON',
  lost: 'LOST',
  warning_closed: 'WARNING_CLOSED',
};

/** Which of our records a Stripe event type is about, for Mark reviewed (null: none of them). */
export function moneyKindOf(
  eventType: string,
): 'PAYMENT' | 'REFUND' | 'DISPUTE' | 'TRANSFER' | null {
  if (eventType.startsWith('transfer.')) return 'TRANSFER';
  if (eventType.startsWith('charge.dispute.')) return 'DISPUTE';
  if (eventType === 'charge.refunded' || eventType.startsWith('charge.refund.')) return 'REFUND';
  if (eventType.startsWith('refund.')) return 'REFUND';
  if (
    eventType.startsWith('checkout.session.') ||
    eventType.startsWith('payment_intent.') ||
    eventType.startsWith('charge.')
  ) {
    return 'PAYMENT';
  }
  return null;
}

export interface ReviewMeta {
  ip?: string | null;
}

/**
 * Clearing a Stripe webhook event that is stuck (FAILED, dead-lettered, or never handled), so
 * it stops holding the platform earnings sweep. Two ways, both Super Admin with a recent MFA code
 * and a reason, both audited:
 *
 *   - retry: runs the event through the normal processor again with a fresh set of attempts.
 *     Processed means cleared; nothing is assumed. Preferred, because the event is applied.
 *   - markReviewed: for an event that can never apply (a booking deleted since, an event type we
 *     wrongly subscribed to). Recorded IGNORED with the reviewer's reason on the row and in the
 *     audit log. The event is NOT applied, so the reviewer has checked it in Stripe first.
 */
@Injectable()
export class StripeWebhookReviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly processor: StripeWebhookProcessor,
    private readonly audit: AuditService,
    private readonly stripe: StripeTreasuryClient,
  ) {}

  async retry(actor: RequestUser, id: string, reason: string, meta: ReviewMeta = {}) {
    await this.superAdmin(actor);
    const row = await this.stuck(id);
    // Conditional on the status read, so two clicks (or the retry sweep) cannot both claim it.
    const reset = await this.prisma.webhookEvent.updateMany({
      where: { id, processingStatus: row.processingStatus },
      data: { processingStatus: WebhookProcessingStatus.FAILED, attempts: 0 },
    });
    if (reset.count !== 1) throw changed();
    await this.processor.process(id);
    const after = await this.prisma.webhookEvent.findUnique({
      where: { id },
      select: { processingStatus: true, errorMessage: true },
    });
    await this.audit.record({
      actorUserId: actor.id,
      action: 'WEBHOOK_RETRIED',
      entityType: 'WebhookEvent',
      entityId: id,
      metadata: {
        provider: 'stripe',
        providerEventId: row.providerEventId,
        eventType: row.eventType,
        previousStatus: row.processingStatus,
        resultStatus: after?.processingStatus ?? null,
        reason,
      },
      ip: meta.ip ?? null,
    });
    return {
      id,
      processingStatus: after?.processingStatus ?? null,
      errorMessage: after?.errorMessage ?? null,
    };
  }

  async markReviewed(actor: RequestUser, id: string, reason: string, meta: ReviewMeta = {}) {
    await this.superAdmin(actor);
    const row = await this.stuck(id);
    const check = await this.closable(row.eventType, row.payload);
    const done = await this.prisma.webhookEvent.updateMany({
      where: { id, processingStatus: row.processingStatus },
      data: {
        processingStatus: WebhookProcessingStatus.IGNORED,
        processedAt: new Date(),
        errorMessage: `Marked reviewed by an admin: ${reason}`.slice(0, 500),
      },
    });
    if (done.count !== 1) throw changed();
    await this.audit.record({
      actorUserId: actor.id,
      action: 'WEBHOOK_MARKED_REVIEWED',
      entityType: 'WebhookEvent',
      entityId: id,
      metadata: {
        provider: 'stripe',
        providerEventId: row.providerEventId,
        eventType: row.eventType,
        previousStatus: row.processingStatus,
        previousError: row.errorMessage,
        stripeCheck: check,
        reason,
      },
      ip: meta.ip ?? null,
    });
    return { id, processingStatus: WebhookProcessingStatus.IGNORED };
  }

  /** The token says Super Admin; the account must still be one, and active, right now. */
  private async superAdmin(actor: RequestUser) {
    // The same read as admin/self-approval's isActiveSuperAdmin, which only configuration code
    // may import (self-approval.spec.ts); this is a role check, not a self-approval.
    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { roles: true, status: true },
    });
    if (!user || user.status !== 'ACTIVE' || !user.roles.includes('SUPER_ADMIN')) {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'Only an active Super Admin can clear a Stripe webhook event.',
        HttpStatus.FORBIDDEN,
      );
    }
  }

  /**
   * Whether an event may be closed WITHOUT being applied. Free for types that move no money on
   * our books (payouts, account updates, anything we do not handle). For a payment, refund,
   * dispute or transfer event, only when Stripe and our record already agree on a final state,
   * i.e. applying the event would change nothing; otherwise Retry is the way.
   * Returns what was checked, for the audit log.
   */
  private async closable(eventType: string, payload: unknown): Promise<string> {
    const kind = moneyKindOf(eventType);
    if (!kind) return 'not a money event';
    const object = ((payload as { object?: Record<string, unknown> } | null)?.object ??
      {}) as Record<string, unknown>;
    if (!this.stripe.configured)
      throw refuse('Stripe is not configured here, so it cannot be checked.');
    try {
      if (kind === 'DISPUTE') return await this.disputeSettled(String(object.id ?? ''));
      if (kind === 'TRANSFER')
        return await this.transferSettled(eventType, String(object.id ?? ''));
      const piId = paymentIntentOf(eventType, object);
      if (!piId) {
        if (eventType.startsWith('checkout.session.')) return 'checkout session without a payment';
        throw refuse('The event names no PaymentIntent to compare.');
      }
      const payment = await this.prisma.payment.findFirst({
        where: {
          provider: 'stripe',
          OR: [{ providerPaymentIntentId: piId }, { providerRef: piId }],
        },
        select: { status: true, refundedMinor: true },
      });
      const pi = await this.stripe.paymentIntentState(piId);
      if (kind === 'REFUND') {
        if (!payment || payment.refundedMinor !== pi.amountRefundedMinor) {
          throw refuse(
            `Stripe has refunded ${pi.amountRefundedMinor} on ${piId} and our records ` +
              `${payment ? payment.refundedMinor : 'have no payment'}.`,
          );
        }
        return `refunds agree (${pi.amountRefundedMinor})`;
      }
      if (pi.status === 'succeeded') {
        if (!payment || !CAPTURED.has(payment.status)) {
          throw refuse(
            `Stripe took the money on ${piId} but our payment is ${payment?.status ?? 'missing'}.`,
          );
        }
        return `payment succeeded at Stripe and here (${payment.status})`;
      }
      if (pi.status === 'canceled' || pi.status === 'requires_payment_method') {
        if (payment && !NOT_CAPTURED.has(payment.status)) {
          throw refuse(`Stripe took no money on ${piId} but our payment is ${payment.status}.`);
        }
        return `no money taken at Stripe or here (${pi.status})`;
      }
      throw refuse(`${piId} is still ${pi.status} at Stripe, not final.`);
    } catch (err) {
      if (err instanceof AppException) throw err;
      throw refuse(`Stripe could not be asked just now (${(err as Error).name}).`);
    }
  }

  private async transferSettled(eventType: string, transferId: string): Promise<string> {
    if (!transferId) throw refuse('The event names no transfer to compare.');
    const t = await this.stripe.transferState(transferId);
    const ours = await this.prisma.settlement.findFirst({
      where: { provider: 'stripe', providerTransferId: transferId },
      select: { transferredMinor: true, transferConfirmedAt: true },
    });
    const atStripe = t.amountMinor - t.amountReversedMinor;
    if (!ours || ours.transferredMinor !== atStripe) {
      throw refuse(
        `Transfer ${transferId} stands at ${atStripe} at Stripe and ` +
          `${ours ? ours.transferredMinor : 'has no settlement'} here.`,
      );
    }
    if (!ours.transferConfirmedAt && !eventType.endsWith('.reversed')) {
      throw refuse(`Transfer ${transferId} is not yet confirmed here.`);
    }
    return `transfer agrees (${atStripe})`;
  }

  private async disputeSettled(disputeId: string): Promise<string> {
    if (!disputeId) throw refuse('The event names no dispute to compare.');
    const status = await this.stripe.disputeStatus(disputeId);
    const ours = await this.prisma.dispute.findUnique({
      where: { provider_providerDisputeId: { provider: 'stripe', providerDisputeId: disputeId } },
      select: { status: true },
    });
    const expected = DISPUTE_FINAL[status];
    if (!expected) throw refuse(`Dispute ${disputeId} is still ${status} at Stripe, not final.`);
    if (ours?.status !== expected) {
      throw refuse(
        `Dispute ${disputeId} is ${status} at Stripe but ${ours?.status ?? 'missing'} here.`,
      );
    }
    return `dispute ${status} at Stripe and here`;
  }

  private async stuck(id: string) {
    const row = await this.prisma.webhookEvent.findUnique({ where: { id } });
    if (!row || row.provider !== 'stripe') {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Stripe webhook event not found.',
        HttpStatus.NOT_FOUND,
      );
    }
    // A handler that died mid-run leaves PROCESSING behind; after a while it is stuck too.
    const abandoned =
      row.processingStatus === WebhookProcessingStatus.PROCESSING &&
      row.updatedAt.getTime() < Date.now() - PROCESSING_ABANDONED_MS;
    if (!UNRESOLVED.includes(row.processingStatus) && !abandoned) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `This event is ${row.processingStatus}, not stuck: nothing to do.`,
        HttpStatus.CONFLICT,
      );
    }
    return row;
  }
}

function paymentIntentOf(eventType: string, o: Record<string, unknown>): string | null {
  const pi = eventType.startsWith('payment_intent.') ? o.id : o.payment_intent;
  if (typeof pi === 'string' && pi) return pi;
  if (pi && typeof pi === 'object' && typeof (pi as { id?: unknown }).id === 'string') {
    return (pi as { id: string }).id;
  }
  return null;
}

/** Mark reviewed refused: the event is about money and Stripe and our records disagree. */
function refuse(why: string) {
  return new AppException(
    ErrorCodes.CONFLICT,
    `Cannot mark this event reviewed: ${why} Use Retry so the event is applied.`,
    HttpStatus.CONFLICT,
  );
}

function changed() {
  return new AppException(
    ErrorCodes.CONFLICT,
    'This event changed while you were looking at it. Reload and try again.',
    HttpStatus.CONFLICT,
  );
}
