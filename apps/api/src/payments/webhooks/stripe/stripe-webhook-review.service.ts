import { HttpStatus, Injectable } from '@nestjs/common';
import { WebhookProcessingStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../../audit/audit.service';
import { AppException, ErrorCodes } from '../../../common/errors';
import type { RequestUser } from '../../../common/decorators';
import { StripeWebhookProcessor } from './stripe-webhook.processor';

const UNRESOLVED: WebhookProcessingStatus[] = [
  WebhookProcessingStatus.FAILED,
  WebhookProcessingStatus.DEAD_LETTER,
  WebhookProcessingStatus.RECEIVED,
];

/** A PROCESSING row untouched this long is taken as abandoned (a handler that died). */
const PROCESSING_ABANDONED_MS = 15 * 60 * 1000;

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
  ) {}

  async retry(actor: RequestUser, id: string, reason: string, meta: ReviewMeta = {}) {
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
    const row = await this.stuck(id);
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
        reason,
      },
      ip: meta.ip ?? null,
    });
    return { id, processingStatus: WebhookProcessingStatus.IGNORED };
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

function changed() {
  return new AppException(
    ErrorCodes.CONFLICT,
    'This event changed while you were looking at it. Reload and try again.',
    HttpStatus.CONFLICT,
  );
}
