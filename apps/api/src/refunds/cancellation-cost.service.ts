import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsService } from '../payments/payments.service';

/**
 * The payment processing cost an organizer bears when THEY cancel a paid show.
 *
 * ── THE RULE (owner policy, 2026-12-12) ───────────────────────────────────────────
 * On an organizer cancellation the buyer gets everything back, fees included, and ETicketsGo gives
 * up its own booking fee. The payment provider (Razorpay, Stripe) keeps its processing fee - and
 * its GST - on the refund. The organizer who cancelled bears that ACTUAL cost, once per payment,
 * deducted from what they are owed, or owed back when there is not enough.
 *
 * ── HOW IT IS CHARGED EXACTLY ONCE ────────────────────────────────────────────────
 * One `CancellationProcessingCost` row per payment, with `paymentId`, `bookingId` and `refundId`
 * each UNIQUE in the database, written with ON CONFLICT DO NOTHING. A refund resent after a lost
 * answer, a booking refunded in several rows, a re-run of the cancellation fan-out and two
 * workers racing each other all meet the same unique key. The deduction itself is the row's
 * amount added to its refund's `organizerShareOfRefund`, and the payout ledger takes each
 * booking's deductions once (what is owed less what allocations already took).
 *
 * ── ACTUAL FIGURES ONLY ───────────────────────────────────────────────────────────
 * The amount is the provider's own (`Payment.processingFeeMinor` when recorded, otherwise asked of
 * the provider: Razorpay payment `fee`, Stripe balance-transaction `fee`). Never
 * `Booking.paymentFeeMinor`, which is our estimate charged to the buyer. While the provider has not
 * answered, the row is PENDING: nothing is charged and `PayoutsService.settle` holds that booking
 * out of payouts, so no payout goes out on a figure known to be incomplete.
 *
 * ── WHEN ──────────────────────────────────────────────────────────────────────────
 * Only once the refund is COMPLETED - a refund that never pays the buyer costs the organizer
 * nothing - and run from the cancellation-refund sweep, which asks the data rather than hooking
 * every path by which a refund completes (call, webhook, reconcile, admin retry).
 */

/** What to record for one completed organizer-cancellation refund. Pure; see the spec. */
export type CancellationCostDecision =
  | { kind: 'NONE'; reason: string }
  | { kind: 'WAIVED'; note: string }
  | { kind: 'CHARGED'; amountMinor: number; source: string }
  | { kind: 'PENDING'; note: string };

export interface CancellationCostFacts {
  paymentMethod: string;
  /** What the organizer already absorbs of the fees on this booking (ORGANIZER_PAYS / SHARED). */
  organizerFeeMinor: number;
  payment: { amountMinor: number; processingFeeMinor: number | null } | null;
}

export function decideCancellationCost(f: CancellationCostFacts): CancellationCostDecision {
  // Cash and counter sales never touched a provider; a free booking has no payment to charge on.
  if (f.paymentMethod !== 'ONLINE') return { kind: 'NONE', reason: 'not paid online' };
  if (!f.payment || f.payment.amountMinor <= 0) return { kind: 'NONE', reason: 'no paid payment' };
  /*
    The organizer already bears fees on this booking (fee mode ORGANIZER_PAYS or SHARED), and a
    cancellation does not return them. Charging the provider's fee as well would make them pay for
    processing twice, so nothing more is charged. Whether a cancellation should return those fees
    and charge the actual cost instead is an owner decision, recorded in the PR.
  */
  if (f.organizerFeeMinor > 0) {
    return {
      kind: 'WAIVED',
      note: 'The organizer already pays the fees on this booking, so processing is not charged twice.',
    };
  }
  if (f.payment.processingFeeMinor !== null && f.payment.processingFeeMinor >= 0) {
    return {
      kind: 'CHARGED',
      amountMinor: f.payment.processingFeeMinor,
      source: 'payment_record',
    };
  }
  return { kind: 'PENDING', note: "Waiting for the payment provider's actual fee." };
}

/** Rows asked about recently are left alone, so a provider that is down is not hammered. */
export const RETRY_AFTER_MS = 10 * 60_000;

@Injectable()
export class CancellationCostService {
  private readonly logger = new Logger('Refunds');

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
  ) {}

  /** Record the cost for newly completed organizer cancellations, then ask about pending ones. */
  async sweep(
    opts: { batchSize?: number; now?: Date } = {},
  ): Promise<{ recorded: number; charged: number; pending: number }> {
    const recorded = await this.record(opts.batchSize ?? 100);
    const { charged, pending } = await this.resolvePending(opts.batchSize ?? 50, opts.now);
    if (recorded > 0 || charged > 0) {
      this.logger.warn(
        `cancellation processing cost: ${recorded} recorded, ${charged} charged, ${pending} still waiting for the provider`,
      );
    }
    return { recorded, charged, pending };
  }

  /**
   * One cost row per completed organizer-cancellation refund whose payment has none yet. Returns
   * how many rows were actually written; a row another worker wrote first is skipped by the
   * database, not by this code.
   */
  async record(take = 100): Promise<number> {
    const refunds = await this.prisma.refund.findMany({
      where: {
        status: 'COMPLETED',
        cancelledByOrganizer: true,
        processingCost: null,
        booking: { cancellationCost: null },
      },
      select: {
        id: true,
        organizationId: true,
        booking: {
          select: {
            id: true,
            currency: true,
            paymentMethod: true,
            organizerFeeMinor: true,
            payment: { select: { id: true, amountMinor: true, processingFeeMinor: true } },
          },
        },
      },
      orderBy: { updatedAt: 'asc' },
      take,
    });

    let written = 0;
    for (const r of refunds) {
      const b = r.booking;
      const decision = decideCancellationCost({
        paymentMethod: b.paymentMethod,
        organizerFeeMinor: b.organizerFeeMinor,
        payment: b.payment,
      });
      if (decision.kind === 'NONE' || !b.payment) continue;
      const now = new Date();
      const res = await this.prisma.cancellationProcessingCost.createMany({
        data: [
          {
            paymentId: b.payment.id,
            bookingId: b.id,
            refundId: r.id,
            organizationId: r.organizationId,
            currency: b.currency.toUpperCase(),
            status: decision.kind,
            amountMinor: decision.kind === 'CHARGED' ? decision.amountMinor : null,
            source: decision.kind === 'CHARGED' ? decision.source : null,
            note: decision.kind === 'CHARGED' ? null : decision.note,
            resolvedAt: decision.kind === 'PENDING' ? null : now,
          },
        ],
        // ON CONFLICT DO NOTHING: the unique keys, not this loop, make it once per payment.
        skipDuplicates: true,
      });
      written += res.count;
    }
    return written;
  }

  /**
   * Ask the provider for the actual fee on PENDING rows not asked about recently. A row becomes
   * CHARGED only with the provider's figure in the booking's currency; anything else leaves it
   * PENDING with the reason, for the next pass or a person.
   */
  async resolvePending(take = 50, now = new Date()): Promise<{ charged: number; pending: number }> {
    const rows = await this.prisma.cancellationProcessingCost.findMany({
      where: {
        status: 'PENDING',
        OR: [
          { lastAttemptAt: null },
          { lastAttemptAt: { lt: new Date(now.getTime() - RETRY_AFTER_MS) } },
        ],
      },
      select: {
        id: true,
        currency: true,
        payment: { select: { provider: true, providerRef: true, processingFeeMinor: true } },
      },
      orderBy: { createdAt: 'asc' },
      take,
    });

    let charged = 0;
    for (const row of rows) {
      const outcome = await this.ask(row);
      if (outcome.kind === 'CHARGED') {
        // Conditional on still PENDING: two passes racing cannot both write a figure.
        const res = await this.prisma.cancellationProcessingCost.updateMany({
          where: { id: row.id, status: 'PENDING' },
          data: {
            status: 'CHARGED',
            amountMinor: outcome.amountMinor,
            providerTaxMinor: outcome.taxMinor,
            source: outcome.source,
            note: null,
            attempts: { increment: 1 },
            lastAttemptAt: now,
            resolvedAt: now,
          },
        });
        charged += res.count;
      } else {
        await this.prisma.cancellationProcessingCost.updateMany({
          where: { id: row.id, status: 'PENDING' },
          data: { note: outcome.note, attempts: { increment: 1 }, lastAttemptAt: now },
        });
      }
    }
    const pending = await this.prisma.cancellationProcessingCost.count({
      where: { status: 'PENDING' },
    });
    return { charged, pending };
  }

  private async ask(row: {
    currency: string;
    payment: { provider: string; providerRef: string | null; processingFeeMinor: number | null };
  }): Promise<
    | { kind: 'CHARGED'; amountMinor: number; taxMinor: number | null; source: string }
    | { kind: 'PENDING'; note: string }
  > {
    const p = row.payment;
    if (p.processingFeeMinor !== null && p.processingFeeMinor >= 0) {
      return {
        kind: 'CHARGED',
        amountMinor: p.processingFeeMinor,
        taxMinor: null,
        source: 'payment_record',
      };
    }
    if (!p.providerRef) {
      return { kind: 'PENDING', note: 'The payment has no provider reference to ask about.' };
    }
    try {
      const fee = await this.payments.providerProcessingFee(p.providerRef, p.provider);
      if (fee.kind === 'NOT_YET') return { kind: 'PENDING', note: fee.reason };
      /*
        A fee in another currency than the booking (a Stripe account settling in USD for a CAD
        charge) is real, but it is not this booking's money: converting it would be our estimate.
        A person decides. The test provider states no currency because it charges nothing.
      */
      if (fee.currency && fee.currency !== row.currency.toUpperCase()) {
        return {
          kind: 'PENDING',
          note: `The provider's fee is in ${fee.currency} but the booking is in ${row.currency}; a person must decide.`,
        };
      }
      return {
        kind: 'CHARGED',
        amountMinor: fee.feeMinor,
        taxMinor: fee.taxMinor,
        source: fee.source,
      };
    } catch (err) {
      return {
        kind: 'PENDING',
        note: `The provider could not be asked: ${err instanceof Error ? err.message : String(err)}`.slice(
          0,
          500,
        ),
      };
    }
  }
}
