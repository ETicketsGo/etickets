import { Injectable, Logger } from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaymentsService } from '../payments.service';

/**
 * Records the payment provider's ACTUAL processing fee on each payment that succeeded, once the
 * provider states it: Razorpay on the captured payment, Stripe on the charge's balance transaction.
 *
 * Why: nothing wrote `Payment.processingFeeMinor`, so the organizer's cancellation preview could
 * only guess the fee the provider keeps, and guessed from the buyer's fee (QA 2026-12-13: a $10
 * Stripe ticket previewed 22c and was charged 63c).
 *
 * The rules (owner, 2026-12-13):
 *   - Never part of payment confirmation. The worker runs this AFTER the confirming transaction
 *     committed, on its own tick; a provider that cannot answer leaves the fee unknown and is
 *     asked again later, and a booking is confirmed or not regardless.
 *   - Written only while the column is empty, in the same UPDATE that checks it: never overwritten,
 *     even by a second worker that asked at the same time.
 *   - A fee in another currency than the payment is not this payment's money: left empty.
 *   - Only payments created from this release on (`processingFeeState` PENDING, the column
 *     default). Older payments are NULL there and never touched: no backfill of history.
 *
 * Asked again with growing gaps (1, 2, 4 ... minutes, at most 6 hours apart), at most
 * `MAX_ATTEMPTS` times and only within `WINDOW_MS` of the payment; then GAVE_UP. A cancellation is
 * still charged the provider's own figure, asked of it then (`CancellationCostService`).
 */
export const FEE_PROVIDERS = ['stripe', 'razorpay'];
export const MAX_ATTEMPTS = 12;
export const WINDOW_MS = 7 * 24 * 3_600_000;
const MAX_GAP_MS = 6 * 3_600_000;

/** How long after the n-th unanswered ask the next one is due. */
export const retryGapMs = (attempts: number) =>
  Math.min(MAX_GAP_MS, 60_000 * 2 ** Math.max(0, attempts - 1));

export interface FeeRecordResult {
  asked: number;
  recorded: number;
  currencyMismatch: number;
  retryLater: number;
  gaveUp: number;
  /** Somebody else wrote the fee while the provider was being asked; theirs stands. */
  alreadySet: number;
}

@Injectable()
export class ProcessingFeeRecorderService {
  private readonly log = new Logger(ProcessingFeeRecorderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
  ) {}

  /** One sweep: the payments whose fee is due to be asked, at most `batchSize` of them. Never throws. */
  async recordDue(opts: { now?: Date; batchSize?: number } = {}): Promise<FeeRecordResult> {
    const now = opts.now ?? new Date();
    const result: FeeRecordResult = {
      asked: 0,
      recorded: 0,
      currencyMismatch: 0,
      retryLater: 0,
      gaveUp: 0,
      alreadySet: 0,
    };
    const batchSize = opts.batchSize ?? 20;
    const candidates = await this.prisma.payment.findMany({
      where: {
        processingFeeState: 'PENDING',
        processingFeeMinor: null,
        provider: { in: FEE_PROVIDERS },
        status: {
          in: [PaymentStatus.SUCCEEDED, PaymentStatus.PARTIALLY_REFUNDED, PaymentStatus.REFUNDED],
        },
        paidAt: { gte: new Date(now.getTime() - WINDOW_MS) },
      },
      orderBy: [{ processingFeeCheckedAt: { sort: 'asc', nulls: 'first' } }, { paidAt: 'asc' }],
      take: batchSize,
      select: {
        id: true,
        provider: true,
        providerRef: true,
        providerPaymentIntentId: true,
        currency: true,
        processingFeeAttempts: true,
        processingFeeCheckedAt: true,
      },
    });
    for (const p of candidates) {
      const attempts = p.processingFeeAttempts ?? 0;
      if (
        p.processingFeeCheckedAt &&
        p.processingFeeCheckedAt.getTime() + retryGapMs(attempts) > now.getTime()
      ) {
        continue;
      }
      result.asked += 1;
      try {
        const outcome = await this.recordOne(p, attempts + 1, now);
        result[outcome] += 1;
      } catch (err) {
        // A database fault on one payment; the next sweep tries again.
        this.log.warn(`fee record failed for payment ${p.id}: ${(err as Error).message}`);
        result.retryLater += 1;
      }
    }
    return result;
  }

  private async recordOne(
    p: {
      id: string;
      provider: string;
      providerRef: string | null;
      providerPaymentIntentId: string | null;
      currency: string;
    },
    attempts: number,
    now: Date,
  ): Promise<'recorded' | 'currencyMismatch' | 'retryLater' | 'gaveUp' | 'alreadySet'> {
    const ref = p.providerRef ?? p.providerPaymentIntentId;
    let fee: Awaited<ReturnType<PaymentsService['providerProcessingFee']>> | null = null;
    if (ref) {
      try {
        // Short and single: a hanging provider must not stretch the webhook tick; the next sweep retries.
        fee = await this.payments.providerProcessingFee(ref, p.provider, {
          timeoutMs: 5_000,
          maxRetries: 0,
        });
      } catch (err) {
        this.log.warn(`provider fee lookup failed for payment ${p.id}: ${(err as Error).message}`);
      }
    }
    const open = { id: p.id, processingFeeMinor: null, processingFeeState: 'PENDING' };
    if (fee?.kind === 'KNOWN') {
      if (!fee.currency || fee.currency.toUpperCase() !== p.currency.toUpperCase()) {
        await this.prisma.payment.updateMany({
          where: open,
          data: {
            processingFeeState: 'CURRENCY_MISMATCH',
            processingFeeAttempts: attempts,
            processingFeeCheckedAt: now,
          },
        });
        this.log.warn(
          `payment ${p.id}: provider fee is in ${fee.currency || 'no currency'}, payment in ${p.currency}; not recorded`,
        );
        return 'currencyMismatch';
      }
      // The guard: only an empty fee is written, checked by the UPDATE itself.
      const written = await this.prisma.payment.updateMany({
        where: open,
        data: {
          processingFeeMinor: fee.feeMinor,
          // What the provider states beside its fee (issue #779): its tax part, how the buyer
          // paid and whether it was international. Null where the provider does not say.
          processingFeeTaxMinor: fee.taxMinor ?? null,
          providerPaymentMethod: fee.method ?? null,
          providerInternational: fee.international ?? null,
          processingFeeState: 'RECORDED',
          processingFeeAttempts: attempts,
          processingFeeCheckedAt: now,
        },
      });
      return written.count === 1 ? 'recorded' : 'alreadySet';
    }
    const gaveUp = attempts >= MAX_ATTEMPTS;
    await this.prisma.payment.updateMany({
      where: open,
      data: {
        processingFeeState: gaveUp ? 'GAVE_UP' : 'PENDING',
        processingFeeAttempts: attempts,
        processingFeeCheckedAt: now,
      },
    });
    return gaveUp ? 'gaveUp' : 'retryLater';
  }
}
