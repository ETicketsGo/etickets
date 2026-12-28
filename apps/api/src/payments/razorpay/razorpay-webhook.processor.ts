import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  PaymentStatus,
  RefundStatus,
  WebhookProcessingStatus,
  razorpayFailureReason,
} from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { PaymentsService } from '../payments.service';
import { SettlementService } from '../settlement/settlement.service';
import { DisputeService } from '../dispute/dispute.service';
import { organizerShareOfProviderRefund } from '../settlement/refund-organizer-share';
import type { PaymentEvent } from '../provider/payment-provider.interface';
import { OpsAlertService } from '../../ops/alerts/ops-alert.service';
import { webhookDeadLetteredAlert } from '../../ops/alerts/ops-alert-messages';
import { LateCaptureService } from '../recovery/late-capture.service';
import { RazorpayLinkedAccountService } from './razorpay-linked-account.service';

const MAX_ATTEMPTS = 6;
const RETRY_BACKOFF_MS = 30_000;
const PROVIDER = 'razorpay';

// ─── Minimal shapes of the Razorpay entities we read (payload.<entity>.entity) ───
interface RzpPayment {
  id?: string;
  order_id?: string;
  amount?: number;
  currency?: string;
  notes?: Record<string, string | number> | null;
  /** Present on a failed payment. `error_description` is merchant prose and is never kept. */
  error_code?: string | null;
  error_reason?: string | null;
  error_source?: string | null;
  error_step?: string | null;
}
interface RzpOrder {
  id?: string;
  receipt?: string;
  amount?: number;
  currency?: string;
  notes?: Record<string, string | number> | null;
}
interface RzpRefund {
  id?: string;
  payment_id?: string;
  amount?: number;
  currency?: string;
}
interface RzpDispute {
  id?: string;
  payment_id?: string;
  amount?: number;
  currency?: string;
  reason_code?: string;
  status?: string;
}
interface RzpTransfer {
  id?: string;
}
/** payload = { payment?: {entity}, order?: {entity}, refund?: {entity}, dispute?: {entity}, transfer?: {entity} } */
interface RazorpayPayload {
  payment?: { entity?: RzpPayment };
  order?: { entity?: RzpOrder };
  refund?: { entity?: RzpRefund };
  dispute?: { entity?: RzpDispute };
  transfer?: { entity?: RzpTransfer };
}
interface StoredPayload {
  account?: string | null;
  object: RazorpayPayload;
}

type DispatchResult = 'processed' | 'ignored';

/**
 * The linked account a Route onboarding event is about. Razorpay puts it on the product entity
 * (`merchant_product.entity.account_id`), the account entity (`account.entity.id`), or the
 * envelope's `account_id`; the first one shaped like an account id wins.
 */
export function linkedAccountIdOf(payload: StoredPayload): string | null {
  const o = (payload.object ?? {}) as Record<
    string,
    { entity?: Record<string, unknown> } | undefined
  >;
  const candidates = [
    o.merchant_product?.entity?.account_id,
    o.product?.entity?.account_id,
    o.account?.entity?.id,
    o.account?.entity?.account_id,
    payload.account,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && /^acc_[A-Za-z0-9]+$/.test(c)) return c;
  }
  return null;
}

/**
 * Processes durably-accepted Razorpay webhook events. Same idempotency/retry/dead-letter
 * discipline as the Stripe processor (atomic RECEIVED/FAILED→PROCESSING claim), reusing
 * the SAME downstream issuance/refund/dispute/settlement services. Kept separate from the
 * Stripe processor so the Stripe path is never touched.
 */
@Injectable()
export class RazorpayWebhookProcessor {
  private readonly logger = new Logger(RazorpayWebhookProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly settlements: SettlementService,
    private readonly disputes: DisputeService,
    private readonly audit: AuditService,
    // Optional so a hand-built processor in a unit test needs no alert double.
    @Optional() private readonly alerts?: OpsAlertService,
    // Optional for the same reason; refunds of a late capture are followed there, not here.
    @Optional() private readonly lateCaptures?: LateCaptureService,
    // Optional for the same reason; Route linked-account status is read back there.
    @Optional() private readonly linkedAccounts?: RazorpayLinkedAccountService,
  ) {}

  async process(webhookEventId: string): Promise<void> {
    const claim = await this.prisma.webhookEvent.updateMany({
      where: {
        id: webhookEventId,
        provider: PROVIDER,
        processingStatus: {
          in: [WebhookProcessingStatus.RECEIVED, WebhookProcessingStatus.FAILED],
        },
      },
      data: { processingStatus: WebhookProcessingStatus.PROCESSING, attempts: { increment: 1 } },
    });
    if (claim.count !== 1) return;

    const record = await this.prisma.webhookEvent.findUnique({ where: { id: webhookEventId } });
    if (!record) return;

    try {
      const result = await this.dispatch(
        record.id,
        record.eventType,
        record.payload as unknown as StoredPayload,
      );
      await this.prisma.webhookEvent.update({
        where: { id: webhookEventId },
        data: {
          processingStatus:
            result === 'processed'
              ? WebhookProcessingStatus.PROCESSED
              : WebhookProcessingStatus.IGNORED,
          processedAt: new Date(),
          errorMessage: null,
        },
      });
      /*
        The counterpart to the order line: proof that a signed delivery was authenticated AND
        what we decided to do about it.

        Only failures were logged here, so a webhook that arrived, verified and processed
        correctly left no trace outside the database - and `IGNORED` (the safe outcome for an
        event we do not act on) was indistinguishable in a log from one that never arrived.
        For the first live transaction those are the two cases you most need to tell apart.
      */
      this.logger.log(
        `razorpay webhook ${result} event=${record.eventType} ` +
          `providerEventId=${record.providerEventId} webhookEvent=${record.id}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const dead = record.attempts >= MAX_ATTEMPTS;
      await this.prisma.webhookEvent.update({
        where: { id: webhookEventId },
        data: {
          processingStatus: dead
            ? WebhookProcessingStatus.DEAD_LETTER
            : WebhookProcessingStatus.FAILED,
          errorMessage: message.slice(0, 500),
        },
      });
      if (dead) {
        this.logger.error(
          `Razorpay webhook ${record.providerEventId} (${record.eventType}) dead-lettered: ${message}`,
        );
        await this.audit.record({
          action: 'WEBHOOK_DEAD_LETTER',
          entityType: 'WebhookEvent',
          entityId: webhookEventId,
          metadata: { provider: PROVIDER, eventType: record.eventType },
        });
        void this.alerts?.notify(
          webhookDeadLetteredAlert({
            provider: PROVIDER,
            webhookEventId,
            providerEventId: record.providerEventId,
            eventType: record.eventType,
            attempts: record.attempts,
          }),
        );
      }
    }
  }

  async processPending(limit = 50): Promise<{ processed: number }> {
    const backoffCutoff = new Date(Date.now() - RETRY_BACKOFF_MS);
    const due = await this.prisma.webhookEvent.findMany({
      where: {
        provider: PROVIDER,
        OR: [
          { processingStatus: WebhookProcessingStatus.RECEIVED },
          {
            processingStatus: WebhookProcessingStatus.FAILED,
            attempts: { lt: MAX_ATTEMPTS },
            updatedAt: { lt: backoffCutoff },
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    for (const e of due) await this.process(e.id);
    return { processed: due.length };
  }

  private async dispatch(
    webhookEventId: string,
    eventType: string,
    payload: StoredPayload,
  ): Promise<DispatchResult> {
    const p = payload.object;
    switch (eventType) {
      case 'order.paid':
      case 'payment.captured':
        return this.handlePayment(this.toPaymentEvent(p, 'payment.succeeded'));
      case 'payment.failed':
        return this.handlePayment(this.toPaymentEvent(p, 'payment.failed'));
      /*
        Only `refund.processed` moves the ledger.

        `refund.created` and `refund.processed` both carry the same refund entity, and both
        used to add its amount to `refundedMinor` and deduct it from the settlement — every
        Razorpay refund was counted twice. `created` means "accepted, not paid"; nothing about
        the money has happened yet, so it is acknowledged and nothing else.
      */
      case 'refund.processed':
        return this.handleRefund(webhookEventId, p);
      case 'refund.created':
        return 'ignored';
      case 'refund.failed':
        return this.handleRefundFailed(p);
      case 'payment.dispute.created':
      case 'payment.dispute.won':
      case 'payment.dispute.lost':
        return this.handleDispute(eventType, p);
      case 'transfer.failed':
        await this.settlements.onTransferFailed(p.transfer?.entity?.id ?? '');
        return 'processed';
      case 'transfer.reversed': {
        /*
          The payload carries the transfer's CUMULATIVE `amount_reversed`, and this used to throw
          it away and set the settlement REVERSED on the strength of the event type alone. It now
          goes through the one reconciliation engine, which compares the cumulative figure with
          what we have already confirmed and applies only the difference.
        */
        const t = p.transfer?.entity as
          | {
              id?: string;
              amount_reversed?: number;
              currency?: string;
              status?: string;
              amount?: number | string;
            }
          | undefined;
        if (!t?.id) return 'ignored';
        if (
          typeof t.amount_reversed === 'number' &&
          (await this.settlements.applyRouteReversalEvidence(t.id, t.amount_reversed))
        ) {
          return 'processed';
        }
        await this.settlements.applyTransferEvidence({
          provider: 'razorpay',
          providerTransferId: t.id,
          currency: t.currency ?? 'inr',
          // Razorpay types `amount` as number | string, so a naive read would concatenate.
          originalTransferredMinor: typeof t.amount === 'number' ? t.amount : null,
          cumulativeReversedMinor: typeof t.amount_reversed === 'number' ? t.amount_reversed : 0,
          providerStatusRaw: typeof t.status === 'string' ? t.status : null,
          observedAt: new Date(),
          source: 'WEBHOOK',
        });
        return 'processed';
      }
      /*
        Route linked-account onboarding. The event only says WHICH account changed; its status
        is read back from Razorpay (product / account), so the payload never sets it.
      */
      case 'product.route.activated':
      case 'product.route.needs_clarification':
      case 'product.route.under_review':
      case 'product.route.suspended':
      case 'account.activated':
      case 'account.under_review':
      case 'account.needs_clarification':
      case 'account.suspended':
      case 'account.updated': {
        const accountId = linkedAccountIdOf(payload);
        if (!accountId || !this.linkedAccounts) return 'ignored';
        return (await this.linkedAccounts.onAccountEvent(accountId)) ? 'processed' : 'ignored';
      }
      case 'transfer.processed':
      case 'settlement.processed':
      case 'settlement.failed':
      case 'payment.authorized':
        // Acknowledged, no state change (settlement.* are Razorpay's own bank settlements
        // to the platform; authorized precedes captured). Recorded as IGNORED, never dropped.
        return 'ignored';
      default:
        return 'ignored';
    }
  }

  private async handlePayment(event: PaymentEvent | null): Promise<DispatchResult> {
    if (!event) return 'ignored';
    await this.payments.processVerifiedEvent(event);
    return 'processed';
  }

  private toPaymentEvent(p: RazorpayPayload, type: PaymentEvent['type']): PaymentEvent | null {
    const payment = p.payment?.entity;
    const order = p.order?.entity;
    const bookingId =
      strOrNull(payment?.notes?.bookingId) ??
      strOrNull(order?.notes?.bookingId) ??
      strOrNull(order?.receipt);
    const amountMinor = payment?.amount ?? order?.amount;
    if (!bookingId || typeof amountMinor !== 'number') return null;
    // Read from the same entity as the amount, so the pair always describes one charge.
    const currency = payment?.amount !== undefined ? payment?.currency : order?.currency;
    return {
      type,
      providerRef: payment?.id ?? order?.id ?? bookingId,
      bookingId,
      amountMinor,
      ...(typeof currency === 'string' && currency ? { currency } : {}),
      /*
        Why it failed, reduced to our own reason. Razorpay said "this business accepts domestic
        (Indian) card payments only" and the buyer was told to "try again" with the same card.
      */
      ...(type === 'payment.failed'
        ? {
            failure: {
              reason: razorpayFailureReason({
                code: payment?.error_code,
                reason: payment?.error_reason,
                source: payment?.error_source,
                step: payment?.error_step,
              }),
              providerCode: payment?.error_reason ?? payment?.error_code ?? null,
            },
          }
        : {}),
    };
  }

  private async handleRefund(webhookEventId: string, p: RazorpayPayload): Promise<DispatchResult> {
    const refund = p.refund?.entity;
    if (!refund?.payment_id) return 'ignored';
    /*
      A refund of a captured payment no booking applied (a late capture) is followed by the
      late-capture workflow, which re-reads the provider's refund list. Nudged here; nothing
      below may treat it as a refund of a sale.
    */
    const lateCapture =
      (await this.lateCaptures?.onProviderRefundEvent(PROVIDER, refund.payment_id)) ?? false;
    const payment = await this.prisma.payment.findFirst({
      where: { providerPaymentIntentId: refund.payment_id },
      select: {
        id: true,
        bookingId: true,
        status: true,
        amountMinor: true,
        organizerNetMinor: true,
        refundedMinor: true,
        currency: true,
        booking: { select: { eventId: true } },
      },
    });
    if (!payment?.booking?.eventId) return lateCapture ? 'processed' : 'ignored';
    /*
      Only a payment its booking APPLIED was ever credited to the organizer's settlement, so only
      such a payment may have a refund debited from it. Checkout verification stamps the payment
      id onto the row before the webhook confirms anything, so an EXPIRED booking's row can carry
      the id of money that never reached a settlement; debiting it there would take an
      organizer's money for a sale that did not happen (found 2026-11-25).
    */
    if (
      payment.status !== PaymentStatus.SUCCEEDED &&
      payment.status !== PaymentStatus.PARTIALLY_REFUNDED &&
      payment.status !== PaymentStatus.REFUNDED
    ) {
      return lateCapture ? 'processed' : 'ignored';
    }

    // Our own refund row first: if it is still being written, this throws and the event is
    // retried BEFORE the ledger below is touched, so the retry cannot add the amount twice.
    if (refund.id) {
      await this.settleRefundRow(refund.id, payment.bookingId, RefundStatus.COMPLETED);
    }

    /*
      Once per Razorpay refund, not once per delivery.

      Deliveries are deduplicated on the event id at ingestion, but a refund can still reach
      here twice under two ids. There is no column for the provider refund id on the payment,
      so the durable webhook store is asked instead: has another `refund.processed` for this
      same refund already been handled (or is being handled right now)?
    */
    if (refund.id) {
      const sibling = await this.prisma.webhookEvent.findFirst({
        where: {
          provider: PROVIDER,
          eventType: 'refund.processed',
          id: { not: webhookEventId },
          processingStatus: {
            in: [WebhookProcessingStatus.PROCESSED, WebhookProcessingStatus.PROCESSING],
          },
          payload: { path: ['object', 'refund', 'entity', 'id'], equals: refund.id },
        },
        select: { id: true },
      });
      if (sibling) return 'processed';
    }

    const refundAmount = refund.amount ?? 0;
    const newTotal = payment.refundedMinor + refundAmount;
    // Idempotency: refund entity amount is per-refund; accumulate but never exceed capture.
    const cappedTotal = Math.min(newTotal, payment.amountMinor);
    const delta = cappedTotal - payment.refundedMinor;
    if (delta <= 0) return 'processed';
    // Our own refund row decides the split; none (a dashboard refund) falls back to pro-rata.
    const ownRow = refund.id
      ? await this.prisma.refund.findFirst({
          where: { providerRef: refund.id, status: RefundStatus.COMPLETED },
          select: {
            amountMinor: true,
            taxAddedMinor: true,
            platformFeeRefundedMinor: true,
            organizerFeeReturnedMinor: true,
          },
        })
      : null;
    const organizerShare = organizerShareOfProviderRefund(delta, ownRow ? [ownRow] : [], payment);
    /*
      AR-54: refundedMinor and the settlement debit commit together or not at all, and the
      payment write is a compare-and-set on the refundedMinor this delta was computed from. Of two
      deliveries racing on the same payment only one can move it, so the settlement is debited
      once. The loser throws rather than returning, so the event is retried: a duplicate of the
      same refund then stops at the sibling check above, and a different refund is added on top
      of the committed total. The transfer reversal calls the provider, so it runs after commit.
    */
    const eventId = payment.booking.eventId;
    const recorded = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.payment.updateMany({
        where: { id: payment.id, refundedMinor: payment.refundedMinor },
        data: {
          refundedMinor: cappedTotal,
          status:
            cappedTotal >= payment.amountMinor
              ? PaymentStatus.REFUNDED
              : PaymentStatus.PARTIALLY_REFUNDED,
        },
      });
      if (claim.count !== 1) {
        throw new Error(
          `Payment ${payment.id} refundedMinor changed while refund ${refund.id ?? '(no id)'} was applied; retrying.`,
        );
      }
      return this.settlements.recordRefund(tx, eventId, refund.currency ?? 'inr', organizerShare);
    });
    await this.settlements.reverseRecordedRefund(recorded, {
      paymentId: payment.id,
      // One reversal per refund: the refund id, or the cumulative total it brought us to.
      causeId: refund.id ?? `total_${cappedTotal}`,
    });
    return 'processed';
  }

  /**
   * Razorpay could not pay a refund it had accepted.
   *
   * The refund row was left PROCESSING when Razorpay answered `pending`, and the tickets were
   * already returned, because at that point the refund was committed at the provider. Nothing
   * can be undone automatically — the seats may have been resold — so the row is marked FAILED,
   * which takes it out of the open-refund set, and the failure is audited and logged at error
   * level for somebody to pay the customer by hand.
   */
  private async handleRefundFailed(p: RazorpayPayload): Promise<DispatchResult> {
    const refund = p.refund?.entity;
    if (!refund?.id) return 'ignored';
    if (refund.payment_id) {
      await this.lateCaptures?.onProviderRefundEvent(PROVIDER, refund.payment_id);
    }
    const payment = refund.payment_id
      ? await this.prisma.payment.findFirst({
          where: { providerPaymentIntentId: refund.payment_id },
          select: { bookingId: true },
        })
      : null;
    const row = await this.settleRefundRow(refund.id, payment?.bookingId, RefundStatus.FAILED);
    if (!row) return 'ignored';
    this.logger.error(
      `Razorpay refund ${refund.id} FAILED at the provider (refund ${row.id}, booking ${row.bookingId}). ` +
        'Its tickets were already cancelled; the customer must be refunded manually.',
    );
    await this.audit.record({
      organizationId: row.organizationId,
      action: 'REFUND_FAILED_AT_PROVIDER',
      entityType: 'Refund',
      entityId: row.id,
      metadata: {
        provider: PROVIDER,
        providerRefundId: refund.id,
        amountMinor: refund.amount ?? row.amountMinor,
        bookingId: row.bookingId,
      },
    });
    return 'processed';
  }

  /**
   * Move our Refund row for a Razorpay refund to its final state.
   *
   * Returns the row when it was changed, or null when there is no row (a refund issued from
   * the Razorpay dashboard) or it was already final. Throws — so the event is retried — when a
   * refund of ours on this booking is still between the provider call and its commit: the row
   * exists but does not carry the provider id yet, and finalising nothing would leave it
   * PROCESSING for ever.
   */
  private async settleRefundRow(
    providerRefundId: string,
    bookingId: string | undefined,
    to: typeof RefundStatus.COMPLETED | typeof RefundStatus.FAILED,
  ): Promise<{
    id: string;
    bookingId: string;
    organizationId: string;
    amountMinor: number;
  } | null> {
    const row = await this.prisma.refund.findFirst({
      where: { providerRef: providerRefundId },
      select: { id: true, bookingId: true, organizationId: true, amountMinor: true, status: true },
    });
    if (!row) {
      const inFlight = bookingId
        ? await this.prisma.refund.findFirst({
            where: { bookingId, status: RefundStatus.PROCESSING, providerRef: null },
            select: { id: true },
          })
        : null;
      if (inFlight) {
        throw new Error(
          `Refund ${inFlight.id} is still being recorded; retrying Razorpay refund ${providerRefundId}.`,
        );
      }
      return null;
    }
    // COMPLETED only from PROCESSING; FAILED from anything not already FAILED.
    const from =
      to === RefundStatus.COMPLETED
        ? [RefundStatus.PROCESSING]
        : [RefundStatus.PROCESSING, RefundStatus.COMPLETED, RefundStatus.REQUESTED];
    const moved = await this.prisma.refund.updateMany({
      where: { id: row.id, status: { in: from } },
      data: { status: to },
    });
    return moved.count === 1 ? row : null;
  }

  private async handleDispute(eventType: string, p: RazorpayPayload): Promise<DispatchResult> {
    const d = p.dispute?.entity;
    if (!d?.id) return 'ignored';
    // Map the Razorpay event to a status the shared dispute service understands.
    const status =
      eventType === 'payment.dispute.won'
        ? 'won'
        : eventType === 'payment.dispute.lost'
          ? 'lost'
          : (d.status ?? 'open');
    await this.disputes.syncFromWebhook(
      {
        id: d.id,
        payment_intent: d.payment_id ?? null,
        amount: d.amount ?? 0,
        currency: d.currency ?? 'inr',
        reason: d.reason_code ?? null,
        status,
      },
      PROVIDER,
    );
    return 'processed';
  }
}

function strOrNull(v: string | number | null | undefined): string | undefined {
  return v == null ? undefined : String(v);
}
