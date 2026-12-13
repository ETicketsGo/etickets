import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { AuditService } from '../audit/audit.service';
import { OpsAlertService } from '../ops/alerts/ops-alert.service';
import { AppException, ErrorCodes } from '../common/errors';
import { independenceFailure } from '../payouts/payout-account-safety';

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
 * ── EVERY FEE MODE ────────────────────────────────────────────────────────────────
 * The cost is charged whoever paid the platform fee. In ORGANIZER_PAYS and SHARED the organizer's
 * own fee on the cancelled tickets is handed back on the refund (`Refund.organizerFeeReturnedMinor`),
 * so in every mode a fully cancelled booking nets the organizer minus the actual cost, nothing more.
 *
 * ── A COST THE PROVIDER NEVER STATES ──────────────────────────────────────────────
 * Asked again with a capped back-off (`nextAttemptDelayMs`). After a day still PENDING, finance is
 * alerted once (CANCELLATION_COST_PENDING) with the reason, and a person settles it by hand
 * (`resolveByHand`): enter the provider dashboard's figure with its reference, or waive it.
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
  payment: { amountMinor: number; processingFeeMinor: number | null } | null;
}

export function decideCancellationCost(f: CancellationCostFacts): CancellationCostDecision {
  // Cash and counter sales never touched a provider; a free booking has no payment to charge on.
  if (f.paymentMethod !== 'ONLINE') return { kind: 'NONE', reason: 'not paid online' };
  if (!f.payment || f.payment.amountMinor <= 0) return { kind: 'NONE', reason: 'no paid payment' };
  /*
    No fee-mode exception: in ORGANIZER_PAYS and SHARED the refund hands the organizer's own fee
    back (`organizerFeeReturnedMinor`), so the actual cost is charged in every mode and never
    stacks on a fee they also lost.
  */
  if (f.payment.processingFeeMinor !== null && f.payment.processingFeeMinor >= 0) {
    return {
      kind: 'CHARGED',
      amountMinor: f.payment.processingFeeMinor,
      source: 'payment_record',
    };
  }
  return { kind: 'PENDING', note: "Waiting for the payment provider's actual fee." };
}

/** The first wait before asking the provider again. Doubles per miss up to `RETRY_CAP_MS`. */
export const RETRY_AFTER_MS = 10 * 60_000;
/** The longest wait between two asks: a figure that never comes is still asked about daily-ish. */
export const RETRY_CAP_MS = 6 * 60 * 60_000;
/** How long a cost may stay PENDING before finance is alerted (once per cost). */
export const PENDING_ALERT_AFTER_MS = 24 * 60 * 60_000;

/** Capped exponential back-off after `attempts` misses (1 → 10 min, 2 → 20 min, ... ≤ 6 h). */
export function nextAttemptDelayMs(attempts: number): number {
  const n = Math.max(1, attempts);
  return Math.min(RETRY_CAP_MS, RETRY_AFTER_MS * 2 ** Math.min(n - 1, 20));
}

/** A person settling a PENDING cost: the provider dashboard's figure, or waiving it. */
export type CancellationCostResolution =
  | { action: 'SET_FEE'; amountMinor: number; evidenceRef: string; reason: string }
  | { action: 'WAIVE'; reason: string };

@Injectable()
export class CancellationCostService {
  private readonly logger = new Logger('Refunds');

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly audit: AuditService,
    @Optional() private readonly alerts?: OpsAlertService,
  ) {}

  /** Record the cost for newly completed organizer cancellations, then ask about pending ones. */
  async sweep(
    opts: { batchSize?: number; now?: Date } = {},
  ): Promise<{ recorded: number; charged: number; pending: number; alerted: number }> {
    const recorded = await this.record(opts.batchSize ?? 100);
    const { charged, pending } = await this.resolvePending(opts.batchSize ?? 50, opts.now);
    const alerted = await this.alertLongPending(opts.now);
    if (recorded > 0 || charged > 0) {
      this.logger.warn(
        `cancellation processing cost: ${recorded} recorded, ${charged} charged, ${pending} still waiting for the provider`,
      );
    }
    return { recorded, charged, pending, alerted };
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
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
      },
      select: {
        id: true,
        attempts: true,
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
          data: {
            note: outcome.note,
            attempts: { increment: 1 },
            lastAttemptAt: now,
            // Capped back-off: a provider that never states the fee is not asked every pass.
            nextAttemptAt: new Date(now.getTime() + nextAttemptDelayMs(row.attempts + 1)),
          },
        });
      }
    }
    const pending = await this.prisma.cancellationProcessingCost.count({
      where: { status: 'PENDING' },
    });
    return { charged, pending };
  }

  /**
   * Tell finance, once per cost, about any cost still PENDING a day after it was recorded. The
   * booking is held out of payouts meanwhile, so silence would hold the organizer's money with
   * nobody knowing why. Marked before sending (conditional on not yet marked), so two workers
   * cannot both alert; an alert lost in delivery is not resent, the cost stays on the admin list.
   */
  async alertLongPending(now = new Date()): Promise<number> {
    const rows = await this.prisma.cancellationProcessingCost.findMany({
      where: {
        status: 'PENDING',
        pendingAlertedAt: null,
        createdAt: { lt: new Date(now.getTime() - PENDING_ALERT_AFTER_MS) },
      },
      select: {
        id: true,
        bookingId: true,
        refundId: true,
        organizationId: true,
        currency: true,
        note: true,
        attempts: true,
        createdAt: true,
        payment: { select: { provider: true } },
      },
      take: 50,
    });
    let alerted = 0;
    for (const row of rows) {
      const claimed = await this.prisma.cancellationProcessingCost.updateMany({
        where: { id: row.id, status: 'PENDING', pendingAlertedAt: null },
        data: { pendingAlertedAt: now },
      });
      if (claimed.count !== 1) continue;
      alerted += 1;
      void this.alerts?.notify({
        kind: 'CANCELLATION_COST_PENDING',
        key: row.id,
        summary: `A cancellation processing cost has waited ${Math.floor((now.getTime() - row.createdAt.getTime()) / 3_600_000)} h for the provider's fee`,
        facts: {
          costId: row.id,
          bookingId: row.bookingId,
          refundId: row.refundId,
          organizationId: row.organizationId,
          provider: row.payment.provider,
          currency: row.currency,
          attempts: row.attempts,
          reason: (row.note ?? 'No answer from the provider yet.').slice(0, 300),
          effect: 'The booking is held out of payouts until the cost is known, entered or waived.',
        },
        where:
          'Admin API POST /admin/payments/cancellation-costs/:id/resolve (FINANCE_RESOLVE, recent ' +
          "MFA): enter the provider dashboard's fee with its reference, or waive it.",
      });
    }
    return alerted;
  }

  /** PENDING costs, oldest first, for finance to settle by hand. */
  listPending(take = 100) {
    return this.prisma.cancellationProcessingCost.findMany({
      where: { status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      take,
      select: {
        id: true,
        bookingId: true,
        refundId: true,
        organizationId: true,
        currency: true,
        note: true,
        attempts: true,
        lastAttemptAt: true,
        nextAttemptAt: true,
        pendingAlertedAt: true,
        createdAt: true,
        payment: { select: { provider: true, providerRef: true, amountMinor: true } },
      },
    });
  }

  /**
   * A person settles a PENDING cost: the fee read from the provider dashboard (with the reference
   * it came from), or waived so the platform absorbs it. Allowed once: the write is conditional on
   * the row still being PENDING, so a second attempt, a race with the sweep or a resend finds it
   * already settled and is refused. The audit row commits with the change or not at all.
   */
  async resolveByHand(
    costId: string,
    input: CancellationCostResolution,
    actorUserId: string,
    now = new Date(),
  ) {
    const reason = input.reason.trim();
    if (reason.length < 10) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Say why, in at least 10 characters.',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (input.action === 'SET_FEE') {
      if (!Number.isInteger(input.amountMinor) || input.amountMinor < 0) {
        throw new AppException(
          ErrorCodes.VALIDATION_FAILED,
          'The fee must be a whole number of minor units, zero or more.',
          HttpStatus.BAD_REQUEST,
        );
      }
      if (!input.evidenceRef.trim()) {
        throw new AppException(
          ErrorCodes.VALIDATION_FAILED,
          'Give the provider dashboard reference the fee was read from.',
          HttpStatus.BAD_REQUEST,
        );
      }
    }
    /*
      Independence, the same rule as payout bank-account verification and settlement release
      (`independenceFailure`): a person who belongs to the organization the cost is charged to may
      not set or waive it, because either way it moves that organization's payout. There is no
      sole-operator exception for this: founder-operated mode never waives ORGANIZATION_MEMBER.
      The refusal is audited.
    */
    const owner = await this.prisma.cancellationProcessingCost.findUnique({
      where: { id: costId },
      select: { organizationId: true },
    });
    if (owner) {
      const memberships = await this.prisma.organizationMember.count({
        where: { organizationId: owner.organizationId, userId: actorUserId },
      });
      const failure = independenceFailure({
        actorUserId,
        savedByUserId: null,
        actorIsMember: memberships > 0,
      });
      if (failure) {
        await this.audit.record({
          actorUserId,
          organizationId: owner.organizationId,
          action: 'CANCELLATION_COST_RESOLVE_REFUSED',
          entityType: 'CancellationProcessingCost',
          entityId: costId,
          metadata: { reasonCode: failure },
        });
        throw new AppException(
          ErrorCodes.SEPARATION_OF_DUTIES,
          'You belong to this organization, so someone else must settle its processing cost.',
          HttpStatus.FORBIDDEN,
          { hold: failure, rule: 'COST_RESOLVER_INDEPENDENT', reason: failure },
        );
      }
    }
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.cancellationProcessingCost.findUnique({
        where: { id: costId },
        select: {
          id: true,
          status: true,
          organizationId: true,
          bookingId: true,
          refundId: true,
          currency: true,
          payment: { select: { amountMinor: true } },
        },
      });
      if (!row) {
        throw new AppException(ErrorCodes.NOT_FOUND, 'Cost not found.', HttpStatus.NOT_FOUND);
      }
      if (input.action === 'SET_FEE' && input.amountMinor > row.payment.amountMinor) {
        throw new AppException(
          ErrorCodes.VALIDATION_FAILED,
          'The fee cannot be more than the payment it was charged on.',
          HttpStatus.BAD_REQUEST,
        );
      }
      const charged = input.action === 'SET_FEE';
      const moved = await tx.cancellationProcessingCost.updateMany({
        where: { id: costId, status: 'PENDING' },
        data: {
          status: charged ? 'CHARGED' : 'WAIVED',
          amountMinor: charged ? input.amountMinor : null,
          source: charged ? 'entered_by_finance' : 'waived_by_finance',
          evidenceRef: charged ? input.evidenceRef.trim().slice(0, 200) : null,
          resolutionReason: reason.slice(0, 500),
          resolvedByUserId: actorUserId,
          resolvedAt: now,
          nextAttemptAt: null,
        },
      });
      if (moved.count !== 1) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          `This cost is already ${row.status === 'PENDING' ? 'being settled' : row.status.toLowerCase()}; it can be settled only once.`,
          HttpStatus.CONFLICT,
        );
      }
      await this.audit.recordInTransaction(tx, {
        actorUserId,
        organizationId: row.organizationId,
        action: charged ? 'CANCELLATION_COST_ENTERED' : 'CANCELLATION_COST_WAIVED',
        entityType: 'CancellationProcessingCost',
        entityId: row.id,
        metadata: {
          bookingId: row.bookingId,
          refundId: row.refundId,
          currency: row.currency,
          ...(charged
            ? { amountMinor: input.amountMinor, evidenceRef: input.evidenceRef.trim() }
            : {}),
          reason,
        },
      });
      return tx.cancellationProcessingCost.findUniqueOrThrow({ where: { id: costId } });
    });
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
