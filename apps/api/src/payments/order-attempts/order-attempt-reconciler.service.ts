import { Injectable, Logger } from '@nestjs/common';
import { ProviderOrderAttemptStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RazorpayOrderService } from '../razorpay/razorpay-order.service';
import { OrderAttemptsService } from './order-attempts.service';

/** How long after an attempt the worker keeps asking the provider about it. */
export const RECONCILE_WINDOW_MS = 24 * 60 * 60_000;
/** The gap between two questions about the same attempt. */
export const RECHECK_AFTER_MS = 30_000;
/** Attempts examined per sweep, so one sweep stays bounded. */
const BATCH = 25;

export interface AttemptSweepReport {
  /** IN_FLIGHT attempts whose caller went silent (crash, restart) and are now UNCERTAIN. */
  leasesExpired: number;
  /** UNCERTAIN Razorpay attempts asked about this sweep. */
  checked: number;
  /** Of those, the ones whose order Razorpay now names (LOCATED). */
  located: number;
  /** Asked, but Razorpay could not answer; asked again next sweep. */
  unreachable: number;
  /** UNCERTAIN Stripe attempts: resolved by replaying the same idempotency key on the next "pay". */
  stripeWaiting: number;
}

/**
 * ── THE WORKER'S HALF OF A LOST ORDER ANSWER ────────────────────────────────────────
 *
 * The buyer's next "pay" resolves an UNCERTAIN attempt itself, but only if they press it, and
 * only if Razorpay's search has caught up by then. This sweep keeps asking in the background,
 * so the order is known even when the buyer has gone, and it turns a request that died
 * mid-call (an API restart, a crash) into an UNCERTAIN attempt within one sweep.
 *
 * Read-only towards the provider: it lists orders, never creates one, and it never writes to a
 * payment. A located order is recorded on the attempt (LOCATED); the buyer's next "pay" stores
 * it on the payment with the booking's money split. Restart-safe: every fact it needs is in the
 * attempt row, and every write is conditional on the status it read.
 */
@Injectable()
export class OrderAttemptReconciler {
  private readonly logger = new Logger(OrderAttemptReconciler.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly attempts: OrderAttemptsService,
    private readonly razorpay: RazorpayOrderService,
  ) {}

  async sweep(now = new Date()): Promise<AttemptSweepReport> {
    const report: AttemptSweepReport = {
      leasesExpired: await this.attempts.expireLeases(),
      checked: 0,
      located: 0,
      unreachable: 0,
      stripeWaiting: 0,
    };
    const since = new Date(now.getTime() - RECONCILE_WINDOW_MS);
    const due = new Date(now.getTime() - RECHECK_AFTER_MS);
    const rows = await this.prisma.providerOrderAttempt.findMany({
      where: {
        status: ProviderOrderAttemptStatus.UNCERTAIN,
        provider: 'razorpay',
        createdAt: { gt: since },
        OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: due } }],
      },
      include: { payment: { select: { amountMinor: true, currency: true } } },
      orderBy: { createdAt: 'asc' },
      take: BATCH,
    });
    for (const row of rows) {
      report.checked++;
      try {
        const found = await this.razorpay.locate(row, {
          bookingId: row.bookingId,
          amountMinor: row.payment.amountMinor,
          currency: row.payment.currency,
        });
        if (found && (await this.attempts.markLocated(row, found.orderId))) {
          report.located++;
          this.logger.log(
            `order attempt located order=${found.orderId} booking=${row.bookingId} attempt=${row.id}`,
          );
        } else if (!found) {
          await this.attempts.noteChecked(row);
        }
      } catch {
        report.unreachable++;
        await this.attempts.noteChecked(row);
      }
    }
    report.stripeWaiting = await this.prisma.providerOrderAttempt.count({
      where: {
        status: ProviderOrderAttemptStatus.UNCERTAIN,
        provider: 'stripe',
        createdAt: { gt: since },
      },
    });
    return report;
  }
}
